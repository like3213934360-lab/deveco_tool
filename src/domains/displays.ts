import { invariant } from "../core/errors.js";

function value(body: string, name: string) {
  const raw = new RegExp(`^ *${name}:[ \\t]*(\\d+(?:\\.\\d+)?)[ \\t]*$`, "m").exec(body)?.[1];
  return raw === undefined ? undefined : Number(raw);
}

export function parseDisplays(raw: string) {
  const dump = raw.replaceAll("\r", "");
  const headers = [...dump.matchAll(/^ *-+ (Screen|Display) ID: (\d+) -+ *$/gm)];
  const sections = headers.map((match, i) => ({ kind: match[1], id: Number(match[2]), body: dump.slice(match.index + match[0].length, headers[i + 1]?.index) }));
  const screens = new Map<number, { id: number; body: string }>();
  for (const screen of sections.filter((s) => s.kind === "Screen")) {
    const displayId = value(screen.body, "DisplayId");
    if (displayId !== undefined && !screens.has(displayId)) screens.set(displayId, screen);
  }
  const clients = new Map<number, string>();
  for (const block of dump.matchAll(/^ *-+ Client Screen Infos -+ *\n([\s\S]*?)(?=^ *-{3,}|(?![\s\S]))/gm)) {
    const body = block[1]!;
    const ids = [...body.matchAll(/^ *ScreenId:[ \t]*(\d+)[ \t]*$/gm)];
    for (const [i, id] of ids.entries()) clients.set(Number(id[1]), body.slice(id.index, ids[i + 1]?.index));
  }
  const displays = sections.filter((s) => s.kind === "Display");
  invariant(displays.length, "DEVICE_OUTPUT_INVALID", "DisplayManagerService returned no numbered display");
  const seen = new Set<number>();
  return displays.map(({ id, body }) => {
    const info = body.split("[DISPLAY INFO]")[1]?.split(/^ *(?:\[|-{3,})/m)[0] ?? "";
    const width = value(info, "Width"), height = value(info, "Height");
    invariant(Number.isSafeInteger(id) && !seen.has(id) && Number.isSafeInteger(width) && width! > 0 && Number.isSafeInteger(height) && height! > 0,
      "DEVICE_OUTPUT_INVALID", "DisplayManagerService returned an incomplete or duplicate display", { id });
    seen.add(id);
    const screen = screens.get(id);
    const screenId = screen?.id;
    const client = screenId === undefined ? "" : clients.get(screenId) ?? "";
    const properties = screen?.body.split("[SCREEN PROPERTY]")[1] ?? "";
    const rotation = value(client, "Rotation") ?? value(properties, "Rotation");
    const source = [client, properties, screen?.body, info].find(x => x && /^ *VirtualPixelRatio:/m.test(x));
    const vpr = source ? value(source, "VirtualPixelRatio") : undefined;
    invariant(!source || typeof vpr === "number" && Number.isFinite(vpr) && vpr > 0, "DEVICE_OUTPUT_INVALID", "Invalid display density", { id });
    return { id, width: width!, height: height!, screen_id: screenId ?? null,
      refresh_rate: value(client, "RefreshRate") ?? value(properties, "RefreshRate") ?? null,
      vpr: vpr ?? null,
      rotation: rotation !== undefined && [0, 90, 180, 270].includes(rotation) ? rotation : null };
  });
}
