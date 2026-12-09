// A context count is for one model request. A turn groups requests without adding their inputs.
export function createContextTimeline() {
  const turns = new Map();
  let turn;
  let latest = null;
  let compactions = 0;

  return {
    start(id) {
      if (!turns.has(id)) turns.set(id, { number: turns.size + 1, first: null, peak: null, compactions: 0 });
      turn = turns.get(id);
    },
    compact() {
      compactions++;
      if (turn) turn.compactions++;
    },
    request(at, tokens, limit, { grouped = true, estimated = false } = {}) {
      if (!Number.isFinite(at) || !Number.isSafeInteger(tokens) || tokens <= 0) return false;
      latest = { at, tokens, limit: Number.isSafeInteger(limit) && limit > 0 ? limit : null, estimated };
      if (turn && grouped) {
        if (turn.first === null) {
          turn.first = tokens;
          if (estimated) turn.firstEstimated = true;
        }
        if (tokens > (turn.peak ?? 0) || (tokens === turn.peak && !estimated)) {
          turn.peak = tokens;
          if (estimated) turn.peakEstimated = true;
          else delete turn.peakEstimated;
        }
      }
      return true;
    },
    result(composition = null) {
      return latest ? {
        latest,
        composition,
        compactions,
        turns: [...turns.values()].filter(({ peak, compactions }) => peak !== null || compactions > 0),
      } : null;
    },
  };
}
