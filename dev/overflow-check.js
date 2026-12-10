// Dev-only: flags text that spills out of its box or is cut off without an ellipsis.
window.addEventListener("load", () => {
  setTimeout(() => {
    const shell = document.getElementById("hud-shell");
    const sr = shell.getBoundingClientRect();
    const out = [];
    const name = (el) =>
      el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") +
      (typeof el.className === "string" && el.className ? "." + el.className.trim().split(/\s+/).join(".") : "");
    for (const el of shell.querySelectorAll("*")) {
      if (el.closest("svg") || el.classList.contains("app-icon")) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none") continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      const scrolls = /(auto|scroll)/.test(cs.overflowX);
      const over = el.scrollWidth - el.clientWidth;
      const text = (el.textContent || "").trim().slice(0, 40);
      if (r.right > sr.right + 0.5 || r.left < sr.left - 0.5) out.push(`OUTSIDE-SHELL ${name(el)} "${text}"`);
      else if (over > 1 && !scrolls && el.clientWidth > 0) {
        if (cs.overflowX === "visible") out.push(`SPILLS ${over}px ${name(el)} "${text}"`);
        else if (cs.textOverflow !== "ellipsis") out.push(`CLIPPED(no ellipsis) ${over}px ${name(el)} "${text}"`);
        else if (/flex/.test(cs.display)) out.push(`CLIPPED(ellipsis has no effect on flex) ${over}px ${name(el)} "${text}"`);
      }
    }
    const pre = document.getElementById("overflow-report");
    pre.textContent = `viewport ${innerWidth}x${innerHeight}\n` + (out.length ? out.join("\n") : "OK");
    if (parent !== window) parent.postMessage(pre.textContent, "*");
  }, 1200);
});
