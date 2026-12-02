import type { EffectivePolicy, ExactRef } from "./layered_orchestration_contract.ts";

export type Projection = { text: string; refs: ExactRef[]; omitted: ExactRef[] };

/** Pure optional working-set projection; canonical observations are not inputs. */
export function projectPolicy(input: {
  policy: EffectivePolicy; read(ref: ExactRef): string; maxChars: number; statusLine: string;
}): Projection {
  if (!Number.isSafeInteger(input.maxChars) || input.maxChars < 0) throw Error("Invalid projection budget");
  const { use } = input.policy;
  const selected = [...use.prompt, ...use.skill, ...use.memory];
  const label = (ref: ExactRef) => `${ref.kind}/${ref.name}@${ref.version}#${ref.hash}`;
  const discovery = [
    ...use.tools.prefer.map(ref => `Prefer ${label(ref)} (permission unchanged)`),
    ...use.subagent.offer.map(ref => `Offer ${label(ref)} (not invoked)`),
  ];
  const fallbacks = selected.map(ref => `Read ${label(ref)} (body omitted: budget)`);
  const sections = [input.statusLine, ...fallbacks, ...discovery].filter(Boolean);
  const size = () => sections.join("\n\n").length;
  // Never silently lose an exact recovery reference when the caller gives too small a budget.
  if (size() > input.maxChars) throw Error("Projection budget cannot fit exact retrieval references");
  const refs: ExactRef[] = [], omitted: ExactRef[] = [];
  const offset = input.statusLine ? 1 : 0;
  selected.forEach((ref, index) => {
    const position = offset + index;
    const body = `${label(ref)}\n${input.read(ref)}`;
    if (size() - sections[position].length + body.length <= input.maxChars) {
      sections[position] = body; refs.push({ ...ref });
    } else omitted.push({ ...ref });
  });
  return { text: sections.join("\n\n"), refs, omitted };
}
