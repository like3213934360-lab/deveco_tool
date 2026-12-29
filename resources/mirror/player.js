"use strict";
const select = selector => document.querySelector(selector);
const canvas = select("canvas"), ctx = canvas.getContext("2d", { alpha: false });
const state = select("#state"), note = select("#note"), own = select("#own"), form = select("form"), field = select("input");
const token = location.hash.slice(1);
history.replaceState(null, "", "/");
const socket = new WebSocket("ws://" + location.host + "/video");
socket.binaryType = "arraybuffer";
let decoder, seq = 0, epoch = -1, control = false, waiting = false, pointer, codec;
let lastDraw = 0, settling, pending, request = 0, minSeq = 0;
function inputReady() {
  clearTimeout(settling);
  const hold = 120 - (performance.now() - lastDraw);
  const enabled = control && !waiting && !pending && seq > minSeq;
  const ready = enabled && hold <= 0;
  canvas.classList.toggle("control", ready);
  select("#back").disabled = select("form button").disabled = !ready;
  if (enabled && hold > 0) settling = setTimeout(inputReady, Math.ceil(hold));
  return ready;
}
const send = data => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(data)); };
const end = message => {
  state.dataset.error = "";
  state.textContent = "投屏已结束";
  note.textContent = message;
  form.hidden = own.hidden = select("#stop").hidden = select("#pause").hidden = select("#back").hidden = true;
  control = false;
  clearTimeout(settling);
  pending = undefined;
  field.value = "";
  pointer = null;
  canvas.hidden = true;
  canvas.width = 0;
  if (decoder && decoder.state !== "closed") decoder.close();
};
function fit() {
  pointer = null;
  const root = canvas.parentElement;
  const scale = Math.min(root.clientWidth / canvas.width, root.clientHeight / canvas.height);
  canvas.style.width = canvas.width * scale + "px";
  canvas.style.height = canvas.height * scale + "px";
}
new ResizeObserver(fit).observe(canvas.parentElement);

function decode(packet) {
  const id = new DataView(packet).getUint32(0);
  const data = new Uint8Array(packet, 4);
  const key = (data[4] & 31) === 7;
  if (key) {
    const next = "avc1." + Array.from(data.subarray(5, 8), n => n.toString(16).padStart(2, "0")).join("");
    if (!decoder || codec !== next) {
      if (decoder && decoder.state !== "closed") decoder.close();
      codec = next;
      decoder = new VideoDecoder({
        output(frame) {
          try {
            if (frame.timestamp <= seq) return;
            if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight || canvas.hidden) {
              canvas.width = frame.displayWidth;
              canvas.height = frame.displayHeight;
              canvas.hidden = false;
              select("#size").textContent = canvas.width + " × " + canvas.height;
              fit();
            }
            ctx.drawImage(frame, 0, 0);
            seq = frame.timestamp;
            lastDraw = performance.now();
            // A swipe can finish before inertial scrolling. Keep displaying
            // every frame but offer another pointer only once motion settles.
            if (control && !pointer) inputReady();
            send({ event: "draw", seq, width: canvas.width, height: canvas.height });
          } finally { frame.close(); }
        },
        error() { send({ event: "decode_error" }); },
      });
      decoder.configure({ codec, optimizeForLatency: true });
    }
  }
  if (!decoder) return;
  if (decoder.decodeQueueSize > 6) {
    decoder.close();
    decoder = undefined;
    send({ event: "resync" });
    return;
  }
  decoder.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: id, data }));
}

function update(info) {
  if (epoch !== info.epoch || info.owner !== "browser" || !info.interactive) {
    pointer = null;
    pending = undefined;
    field.value = "";
  }
  epoch = info.epoch;
  control = info.owner === "browser" && info.interactive;
  waiting = info.busy;
  minSeq = info.min_seq ?? 0;
  // A state broadcast, ownership change or lost acknowledgement cannot authorize a retry.
  if (pending && info.receipt?.request === pending.request) {
    if (info.receipt.action_sent === false && pending.text && !field.value) field.value = pending.text;
    pending = undefined;
  }
  inputReady();
  own.hidden = select("#stop").hidden = !info.interactive;
  select("#pause").hidden = !info.interactive || info.owner !== "mcp";
  own.disabled = info.owner === "switching";
  own.textContent = control ? "交还控制" : "接管手机";
  form.hidden = select("#back").hidden = !control;
  state.textContent = ({ mcp: "MCP 控制中", paused: "已暂停", switching: "正在交接", browser: "浏览器控制中", user: "手机端接管" })[info.owner];
  note.textContent = info.message || (waiting || pending ? "正在核对操作结果…" : control ? "点击或长按，滑动列表，按住后移动可拖动" :
    info.interactive ? "接管会拦截下一步自动操作，交还后需确认才能继续" : "只读投屏 · 仅在本机显示");
}
socket.onopen = () => send({ token });
socket.onclose = e => end(e.code === 1000 ? "会话已关闭" : "连接已断开或链接已失效，请重新获取本机投屏链接");
socket.onmessage = e => {
  if (typeof e.data !== "string") {
    try { decode(e.data); } catch { send({ event: "decode_error" }); }
  } else update(JSON.parse(e.data));
};
window.captureFrame = () => seq && !canvas.hidden ? { seq, width: canvas.width, height: canvas.height,
  image: canvas.toDataURL("image/jpeg", 0.9).split(",")[1] } : null;

function point(event, r) {
  if (event.clientX < r.left || event.clientX >= r.right || event.clientY < r.top || event.clientY >= r.bottom) return;
  return { x: Math.floor((event.clientX - r.left) * canvas.width / r.width), y: Math.floor((event.clientY - r.top) * canvas.height / r.height) };
}
function act(step, frame = seq) {
  if (control && !waiting && !pending && frame && socket.readyState === WebSocket.OPEN) {
    pending = { request: ++request, text: step.text };
    inputReady();
    note.textContent = "正在核对操作结果…";
    send({ event: "act", request, seq: frame, epoch, step });
    return true;
  }
}
// Send a complete gesture only on release. Cancellation, resize and takeover cannot strand a finger.
canvas.onpointerdown = e => {
  if (!canvas.classList.contains("control") || pointer || !e.isPrimary || e.button !== 0) return;
  const rect = canvas.getBoundingClientRect();
  const at = point(e, rect);
  if (!at) return;
  pointer = { id:e.pointerId, at, seq, time:performance.now(), rect, width:innerWidth, height:innerHeight };
  canvas.setPointerCapture(e.pointerId);
};
canvas.onpointercancel = canvas.onlostpointercapture = () => {
  if (pointer) { pointer = null; inputReady(); }
};
canvas.onpointerup = e => {
  if (e.pointerId !== pointer?.id) return;
  const { at, seq: frame, time, rect, width, height } = pointer;
  pointer = null;
  inputReady();
  // The mouse can be released before the ResizeObserver callback runs.
  const now = canvas.getBoundingClientRect();
  if (width !== innerWidth || height !== innerHeight ||
      rect.x !== now.x || rect.y !== now.y || rect.width !== now.width || rect.height !== now.height) return;
  const to = point(e, now);
  if (!to) return;
  const elapsed = performance.now() - time;
  if (Math.hypot(at.x - to.x, at.y - to.y) < 7)
    act(elapsed < 500 ? { op:"click", ...at } : { op:"long_click", ...at, duration_ms:Math.min(5000, Math.round(elapsed)) }, frame);
  else act({ op:elapsed < 600 ? "swipe" : "drag", ...at, x2:to.x, y2:to.y }, frame);
};
canvas.oncontextmenu = e => e.preventDefault();
own.onclick = () => send({event:control ? "release" : "takeover", epoch});
select("#pause").onclick = () => send({event:"pause", epoch});
select("#stop").onclick = () => send({event:"stop", epoch});
select("#back").onclick = () => !pointer && inputReady() && act({op:"key",key:"back"});
form.onsubmit = event => {
  event.preventDefault();
  if (!pointer && field.value && inputReady() && act({op:"type", text:field.value})) field.value = "";
};
window.onpagehide = () => socket.close();
