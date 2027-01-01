export type GeneratedCoverImage = {
  base64: string;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
};

export type CoverProviderErrorCode =
  | "PROVIDER_NOT_CONFIGURED"
  | "PROVIDER_TIMEOUT"
  | "SAFETY_BLOCKED"
  | "PROVIDER_ERROR"
  | "LEASE_LOST";

export class CoverProviderError extends Error {
  readonly code: CoverProviderErrorCode;
  readonly isUncertainTimeout: boolean;

  constructor(message: string, code: CoverProviderErrorCode, isUncertainTimeout: boolean) {
    super(message);
    this.name = "CoverProviderError";
    this.code = code;
    this.isUncertainTimeout = isUncertainTimeout;
  }
}

function normalizeImageMime(raw: string | undefined): "image/jpeg" | "image/png" | "image/webp" {
  const normalized = (raw || "").trim().toLowerCase();
  if (normalized === "image/png") return "image/png";
  if (normalized === "image/webp") return "image/webp";
  return "image/jpeg";
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError" || error.name === "TimeoutError") return true;
  const cause = (error as Error & { cause?: { code?: string; name?: string } }).cause;
  const code = cause?.code ?? "";
  return (
    code === "ETIMEDOUT" ||
    code === "ECONNRESET" ||
    code === "UND_ERR_HEADERS_TIMEOUT" ||
    code === "UND_ERR_BODY_TIMEOUT" ||
    error.message.toLowerCase().includes("timeout")
  );
}

export const DEFAULT_GEMINI_COVER_MODEL = "gemini-3.1-flash-lite-image";

export function resolveGeminiCoverModel(): string {
  return process.env.GEMINI_COVER_MODEL?.trim() || DEFAULT_GEMINI_COVER_MODEL;
}

type GeminiGenerateContentPart = {
  inlineData?: { data?: string; mimeType?: string };
  inline_data?: { data?: string; mime_type?: string };
};

type GeminiGenerateContentResponse = {
  promptFeedback?: { blockReason?: string };
  candidates?: Array<{
    finishReason?: string;
    content?: { parts?: GeminiGenerateContentPart[] };
  }>;
};

/**
 * Server-only Gemini/Imagen REST call using GEMINI_API_KEY.
 * Defaults to `gemini-3.1-flash-lite-image` via `:generateContent`, keeping
 * legacy `:predict` support when `GEMINI_COVER_MODEL` is set to an `imagen-*` model.
 * Credentials are passed solely via the `x-goog-api-key` header and never bundled to the client.
 */
export async function generateCoverImage(
  prompt: string,
  options?: { signal?: AbortSignal; fetchImpl?: typeof fetch }
): Promise<GeneratedCoverImage> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new CoverProviderError(
      "Cover generation service is not configured (GEMINI_API_KEY).",
      "PROVIDER_NOT_CONFIGURED",
      false
    );
  }

  const trimmedPrompt = prompt.trim();
  if (trimmedPrompt.length < 3 || trimmedPrompt.length > 1000) {
    throw new CoverProviderError(
      "Prompt must be between 3 and 1,000 characters.",
      "PROVIDER_ERROR",
      false
    );
  }

  const model = resolveGeminiCoverModel();
  const isImagen = model.toLowerCase().startsWith("imagen-");
  const action = isImagen ? "predict" : "generateContent";
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:${action}`;
  const requestBody = isImagen
    ? {
        instances: [{ prompt: trimmedPrompt }],
        parameters: {
          sampleCount: 1,
          aspectRatio: "1:1",
          outputOptions: { mimeType: "image/jpeg" }
        }
      }
    : {
        contents: [{ parts: [{ text: trimmedPrompt }] }],
        generationConfig: {
          responseModalities: ["IMAGE"],
          imageConfig: { aspectRatio: "1:1" }
        }
      };
  const fetchFn = options?.fetchImpl ?? fetch;

  let response: Response;
  try {
    response = await fetchFn(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey
      },
      body: JSON.stringify(requestBody),
      signal: options?.signal,
      cache: "no-store"
    });
  } catch (error) {
    if (error instanceof CoverProviderError) throw error;
    if (options?.signal?.reason instanceof Error && options.signal.reason.message === "LEASE_LOST") {
      throw new CoverProviderError("Generation lease expired before completion.", "LEASE_LOST", false);
    }
    if (isTimeoutError(error)) {
      throw new CoverProviderError(
        "The image provider timed out before returning a response.",
        "PROVIDER_TIMEOUT",
        true
      );
    }
    throw new CoverProviderError(
      "Could not reach the image generation provider.",
      "PROVIDER_ERROR",
      true
    );
  }

  if (!response.ok) {
    if (response.status === 408 || response.status === 504) {
      throw new CoverProviderError(
        "The image provider timed out while rendering your cover.",
        "PROVIDER_TIMEOUT",
        true
      );
    }
    if (response.status === 400) {
      throw new CoverProviderError(
        "Prompt was rejected by the image generator. Try adjusting your description.",
        "SAFETY_BLOCKED",
        false
      );
    }
    throw new CoverProviderError(
      `Image generation provider returned status ${response.status}.`,
      "PROVIDER_ERROR",
      false
    );
  }

  if (isImagen) {
    const data = (await response.json().catch(() => null)) as {
      predictions?: Array<{ bytesBase64Encoded?: string; mimeType?: string }>;
    } | null;

    const prediction = data?.predictions?.[0];
    if (!prediction?.bytesBase64Encoded) {
      throw new CoverProviderError(
        "No image was returned (it may have been filtered). Try a different prompt.",
        "SAFETY_BLOCKED",
        false
      );
    }

    return {
      base64: prediction.bytesBase64Encoded,
      mimeType: normalizeImageMime(prediction.mimeType)
    };
  }

  const data = (await response.json().catch(() => null)) as GeminiGenerateContentResponse | null;
  const candidate = data?.candidates?.[0];
  if (data?.promptFeedback?.blockReason || candidate?.finishReason === "SAFETY") {
    throw new CoverProviderError(
      "Prompt was blocked by the image generator's safety filters. Try adjusting your description.",
      "SAFETY_BLOCKED",
      false
    );
  }

  const parts = candidate?.content?.parts ?? [];
  const imagePart = parts.find((part) => part.inlineData?.data || part.inline_data?.data);
  const base64 = imagePart?.inlineData?.data ?? imagePart?.inline_data?.data;
  const rawMime = imagePart?.inlineData?.mimeType ?? imagePart?.inline_data?.mime_type;
  if (!base64) {
    throw new CoverProviderError(
      "No image was returned (it may have been filtered). Try a different prompt.",
      "SAFETY_BLOCKED",
      false
    );
  }

  return {
    base64,
    mimeType: normalizeImageMime(rawMime)
  };
}
