import fs from "node:fs";
import { pipeline } from "node:stream/promises";
import type { TestSession } from "./uitest.js";

type Embedded = { file: string; mime: "image/jpeg" | "image/png" };
const escape = (value: unknown) => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const badge = (value: string) => {
  const tone = value === "passed" ? "pass" : value === "failed" ? "fail" : "other";
  return `<strong class="badge ${tone}">${escape(value)}</strong>`;
};

const header = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>DevEco · UI test</title>
<style>
:root{font:16px/1.5 system-ui,sans-serif;color:#182133;background:#f5f7fa}
body{max-width:940px;margin:auto;padding:clamp(12px,4vw,40px);overflow-wrap:anywhere}
header,article,section{border:1px solid #d7deea;border-radius:16px;background:white;padding:1.2rem;margin:.9rem 0}
h1,h2,h3,p{margin:.3em 0 .6em}h2{margin-top:1.4rem}h3{font-size:1rem}
small,figcaption{color:#526277}.badge{font-size:.82rem;text-transform:uppercase;display:inline-block;border-radius:.6em;padding:.24em .7em;vertical-align:middle}
.pass{color:#065238;background:#dcfce7}.fail{color:#921b24;background:#fee2e2}.other{color:#744000;background:#fef3c7}
pre{white-space:pre-wrap;font-size:.9rem}li{margin:.5rem 0}summary{cursor:pointer;color:#174989}
.shots{display:flex;flex-wrap:wrap;gap:1rem}figure{margin:0;flex:1 1 240px}img{width:100%;max-height:680px;object-fit:contain;border-radius:8px}
@media print{article,figure{break-inside:avoid}body{padding:0}img{max-height:45vh}}
</style></head><body>`;

/** Static HTML. Embed raster screenshots in chunks, never interpolating logs or app text as markup. */
export async function writeUiReport(file: string, session: TestSession, missing: Set<number>, images: Map<string, Embedded>, signal?: AbortSignal) {
  const used = new Map<string, string>();
  async function* picture(id: string | undefined, label: string) {
    if (!id) return;
    const image = images.get(id);
    if (!image) { yield `<p>${label} unavailable · ${escape(id)}</p>`; return; }
    const existing = used.get(id);
    if (existing) { yield `<a href="#${existing}">View ${label.toLowerCase()}</a>`; return; }
    const anchor = `image-${used.size}`;
    used.set(id, anchor);
    yield `<figure id="${anchor}"><figcaption>${label}</figcaption><img loading="lazy" alt="${label}" src="data:${image.mime};base64,`;
    yield* fs.createReadStream(image.file, { encoding: "base64", signal });
    yield '"></figure>';
  }
  async function* page() {
    const s = session;
    yield header;
    yield `<header><small>DevEco · UI TEST · ${escape(s.id)}</small><h1>${escape(s.bundle ?? "UI test")} ${badge(s.status)}</h1>
      <p>${escape(s.target)} · ${escape(new Date(s.started).toISOString())} · ${Math.round(((s.finished ?? s.started) - s.started) / 1000)} s</p>
      <p>${s.steps.length} steps · ${s.reviews.length} visual reviews · ${s.checklist.length - missing.size} / ${s.checklist.length} checklist items covered</p>
      ${s.installation_changed ? "<p>Installation changed during testing.</p>" : ""}</header>
      <section><h2>Checklist</h2><ol>`;
    for (const [i, item] of s.checklist.entries()) yield `<li>${badge(missing.has(i + 1) ? "missing" : "passed")} ${escape(item)}</li>`;
    yield `</ol><details><summary>Original plan</summary><pre>${escape(s.plan)}</pre></details></section>
      <main><h2>Steps</h2>`;
    for (const st of s.steps) {
      const outcome = st.unconfirmed && st.passed !== false ? "unconfirmed" : st.kind === "review" ? (st.detail as { outcome?: string } | undefined)?.outcome : st.passed === undefined ? "observed" : st.passed ? "passed" : "failed";
      yield `<article><h3>#${escape(st.n)} · ${escape(st.kind)} ${badge(outcome ?? "pending")}</h3>
        ${st.checklist_item ? `<small>Checklist #${escape(st.checklist_item)}</small>` : ""}
        ${st.checkpoint !== undefined ? `<small>Checkpoint ${escape(st.checkpoint)}</small>` : ""}
        <p>${escape(st.description ?? st.action?.action ?? "")}</p>`;
      if (st.detail !== undefined) yield `<details><summary>Result</summary><pre>${escape(JSON.stringify(st.detail, null, 2))}</pre></details>`;
      if (st.elements) yield `<details><summary>Observed elements</summary><pre>${escape(st.elements)}</pre></details>`;
      yield '<div class="shots">';
      yield* picture(st.before, "Before");
      yield* picture(st.after, "After");
      yield "</div></article>";
    }
    if (s.reviews.length) yield "<h2>Visual reviews</h2>";
    for (const [index, review] of s.reviews.entries()) {
      yield `<article><h3>R${index} · ${escape(review.requirement)} ${badge(review.unconfirmed && review.outcome !== "failed" ? "unconfirmed" : review.outcome ?? "pending")}</h3>
        <small>Step #${escape(review.step)} · Checklist #${escape(review.checklist_item)}</small><p>${escape(review.reason)}</p>`;
      yield* picture(review.screenshot, "Review image");
      yield "</article>";
    }
    yield "</main></body></html>";
  }
  await pipeline(page(), fs.createWriteStream(file, { flags: "wx", mode: 0o600 }), { signal });
}
