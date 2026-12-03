// Prose stats' worker: the engine (proseengine.ts) off the page, so working out a novel's stats
// never holds up the typing. The page (prosemod.ts) sends it what to work out; it asks the page
// for what it doesn't know (the page asks Rust), and sends the stats back, their positions moved
// rather than copied.
//
// Messages in: {kind: "stats", id, request}, {kind: "answer", id, answer}, {kind: "forgetCommon"}.
// Messages out: {kind: "need", id, run, need} (`run`: the request it's for), {kind: "stats", id,
// stats}, {kind: "error", id, error}.

import { ProseEngine, type Answer, type Need, type Request } from "./proseengine";

type In =
  | { kind: "stats"; id: number; request: Request }
  | { kind: "answer"; id: number; answer: Answer }
  | { kind: "forgetCommon" };

const worker = self as unknown as {
  onmessage: ((e: MessageEvent<In>) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
};

const engine = new ProseEngine();
const waiting = new Map<number, (answer: Answer) => void>();
let asked = 0;

worker.onmessage = (e) => {
  const m = e.data;
  if (m.kind === "answer") {
    waiting.get(m.id)?.(m.answer);
    waiting.delete(m.id);
  } else if (m.kind === "forgetCommon") {
    engine.forgetCommon();
  } else if (m.kind === "stats") {
    const ask = (need: Need) =>
      new Promise<Answer>((resolve) => {
        const id = ++asked;
        waiting.set(id, resolve);
        worker.postMessage({ kind: "need", id, run: m.id, need });
      });
    engine.stats(m.request, ask).then(
      (stats) => {
        const p = stats.positions;
        worker.postMessage({ kind: "stats", id: m.id, stats }, [p.from.buffer, p.to.buffer, p.inc.buffer]);
      },
      (error) => worker.postMessage({ kind: "error", id: m.id, error: String(error) }),
    );
  }
};
