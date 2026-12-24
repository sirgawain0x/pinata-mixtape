import { useEffect, useState } from "react";

export function usePlaylistUsage() {
  const [remaining, setRemaining] = useState<number | null>();

  const [credit, setCredit] = useState(false);
  const [payer, setPayer] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    fetch("/app/api/agent/usage", { signal: controller.signal, cache: "no-store" })
      .then(async response => {
        if (!response.ok) return;
        const data = await response.json();
        if (controller.signal.aborted) return;
        if (data.checkout) setPayer(data.payer);
        setCredit(data.credit);
        setRemaining(current => current === undefined ? data.remaining : current);
      })
      .catch(() => { /* The generation endpoint also enforces the limit. */ });
    return () => controller.abort();
  }, []);

  function updateUsage(response: Response) {
    const value = response.headers.get("X-AI-Remaining");
    if (value !== null) setCredit(response.headers.get("X-AI-Credit") === "true");
    if (value !== null) setRemaining(Number(value));
    else if (response.ok) setRemaining(null);
  }

  const notice = remaining == null ? "" : remaining === 0
    ? credit ? "Paid AI request available. Your next successful reply uses one request." : "You’ve used all three free AI requests. Use the manual form to continue."
    : `${remaining} of 3 free AI requests left. Follow-ups and regenerations count.`;
  return { exhausted: remaining === 0 && !credit, payer, setCredit, notice, updateUsage };
}
