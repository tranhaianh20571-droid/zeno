import { createRoot } from "react-dom/client";
import "../../../../ui/src/styles.css";
import { MiniSkydiveFeedbackBarApp } from "./MiniSkydiveFeedbackBarApp.js";

function applySavedThemeClass(): void {
  const saved = localStorage.getItem("zcode-theme");
  const pref =
    saved === "light" ||
    saved === "dark" ||
    saved === "zai-light" ||
    saved === "zai-dark" ||
    saved === "system"
      ? saved
      : "zai-dark";
  const resolvedDark =
    pref === "system"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : pref === "dark" || pref === "zai-dark";
  const applied =
    pref === "system"
      ? resolvedDark
        ? "zai-dark"
        : "zai-light"
      : pref === "dark"
        ? "zai-dark"
        : pref === "light"
          ? "zai-light"
          : pref;
  document.documentElement.classList.toggle("dark", resolvedDark);
  document.documentElement.classList.toggle("theme-zai-light", applied === "zai-light");
  document.documentElement.classList.toggle("theme-zai-dark", applied === "zai-dark");
}

applySavedThemeClass();

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(<MiniSkydiveFeedbackBarApp />);
}
