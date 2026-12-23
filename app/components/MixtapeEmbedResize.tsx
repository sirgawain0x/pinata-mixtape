"use client";

import { useEffect } from "react";

/**
 * Posts safe document height resize messages to an embedding Creative TV iframe parent.
 */
export default function MixtapeEmbedResize() {
  useEffect(() => {
    if (typeof window === "undefined" || window.parent === window) return;

    const sendHeight = () => {
      const height = Math.max(
        document.documentElement.scrollHeight,
        document.body.scrollHeight
      );
      window.parent.postMessage({ type: "mixtape:embed:height", height }, "*");
    };

    sendHeight();
    const observer = new ResizeObserver(sendHeight);
    observer.observe(document.body);
    window.addEventListener("resize", sendHeight);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", sendHeight);
    };
  }, []);

  return null;
}
