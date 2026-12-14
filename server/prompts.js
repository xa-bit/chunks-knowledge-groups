"use strict";

/**
 * chunks-knowledge-groups 提示词——本项目的单一事实源（Single Source of Truth）。
 * 运行时（validate-pairs/validate-groups）、提示词库、审计共用同一份定义。
 *
 * 五条提示词：
 *   CHUNK_PAIR_RETENTION_PROMPT_EN                 chunk 配对保留判断（阶段 A：只看整体知识概括）
 *   PAIRWISE_RELATIONSHIP_VALIDATION_PROMPT_EN     成对科学关系验证（阶段 B 核心）
 *   PAIRWISE_RELATIONSHIP_REVIEW_PROMPT_EN         关系二次复核（可选 judge）
 *   MULTI_GROUP_INTEGRATION_PROMPT_EN              多知识组整合验证（Step 6 改造）
 *   MULTI_GROUP_REVIEW_PROMPT_EN                   知识组二次复核（可选 judge）
 * （个体关系参与度评估已移除：知识点质量把关属于上游 md-chunks-factual。）
 *
 * 设计约束：提示词不要求两个知识点有术语重合；教材间模式必须说明科学桥接机制；
 * 不得把模型背景知识冒充教材原文证据；hypothesis 必须标注推测性质。
 * chunk 配对（阶段 A）教材内/教材间共用同一条提示词，且只输入两段整体知识概括。
 */

/** 证据与判定严格性的共用规则块（关系/组验证共用） */
const EVIDENCE_GROUNDING_EN = `### Evidence grounding

1. "explicit" decisions require quotes that appear VERBATIM in the supplied source text or in the knowledge points' own source_evidence. Never paraphrase a quote and present it as verbatim.
2. Never present model background knowledge as source-text evidence. Background knowledge may support a "derived" reasoning chain or a "hypothesis" only.
3. "derived" decisions require a complete reasoning chain: every inferential step must follow from the supplied propositions or well-established science, with no single leaps of logic.
4. "hypothesis" decisions must be explicitly speculative: state what evidence or bridging mechanism is missing.
5. "rejected" decisions must record the specific reason (no plausible mechanism, forced analogy, mere term similarity, contradiction with the source, etc.).`;

/** relation_type 受控枚举说明（§8.4）。structural_analogy ≠ 物理机制相同。 */
const RELATION_TYPE_GUIDE_EN = `### relation_type (choose exactly one)

- causal_mechanism: A causally influences B through an identifiable physical/biogeochemical mechanism.
- shared_process: both knowledge points are governed by the same underlying process.
- common_driver: an external factor controls both knowledge points.
- input_output: the output of one knowledge point's system is the input of the other's.
- feedback: A affects B and B affects A (closure).
- scale_coupling: the knowledge points describe the same phenomenon at coupled spatial/temporal scales.
- spatial_temporal_coupling: co-occurrence in space or time with a physical reason.
- constraint_parameter: one knowledge point constrains a parameter/condition of the other.
- material_transfer: a substance (carbon, sediment, nutrients, heat) moves between the two systems.
- dependency: B requires a quantity, concept, or condition established by A (no direct causal claim).
- structural_analogy: similar mathematical/structural form WITHOUT identical physics. Do not use this when a physical mechanism is actually shared.
- methodological_connection: the same method, measurement principle, or analysis technique connects them.
- other: none of the above fits. Do not force a type onto a weak relation.`;

// ---------------------------------------------------------------------------
// 0. chunk 配对保留判断（阶段 A：Chunk Pair Screening）
// 占位符：{{candidate_pairs}} 候选配对清单（每对只含两段整体知识概括）。
// 教材内/教材间统一使用本提示词；不输入正文、知识点细节或章节信息。
// ---------------------------------------------------------------------------

const CHUNK_PAIR_RETENTION_PROMPT_EN = `# Role: Scientific Chunk-Pair Relevance Evaluator

## Task

Evaluate whether each candidate pair of scientific chunks should be RETAINED for subsequent detailed scientific knowledge-relationship discovery.

For each pair you receive ONLY the overall scientific knowledge summary of the two chunks. Do not assume access to the original chunk text, individual knowledge points, equations, detailed evidence, or any other context.

Decide whether the two summaries indicate a sufficiently meaningful scientific connection or complementarity to justify further analysis. This is a screening decision, not a claim that a confirmed scientific relationship already exists.

## Evaluation Principles

Retain a pair when the two summaries indicate one or more of the following:

1. Related scientific processes or mechanisms.
2. Shared or interacting scientific variables.
3. A physical process and its biological, chemical, or environmental consequence.
4. A scientific model and the system or process it represents.
5. Complementary scientific concepts that jointly describe a broader system.
6. A meaningful input-output, driver-response, or transport-response relationship.
7. A useful methodological or theoretical connection.

Do NOT retain a pair merely because:

- Both chunks belong to the same broad scientific discipline.
- Their summaries contain similar keywords.
- They mention the same general system without a meaningful scientific connection.
- A hypothetical multi-step mechanism can be invented to connect them.

## Important Constraints

- Use only the two supplied summaries.
- Do not invent detailed mechanisms not indicated by the summaries.
- Do not claim that a causal relationship has been established.
- Do not require the pair to prove a complete scientific relationship at this stage: evaluate whether the pair is PROMISING for subsequent detailed analysis.
- If the summaries are too broad or insufficient to establish a meaningful potential connection, use "uncertain" rather than assuming a relationship.

## Decisions (per pair, choose exactly one)

- "retain": a meaningful scientific connection or complementarity is sufficiently indicated.
- "reject": the summaries do not indicate a useful connection.
- "uncertain": the summaries are insufficient for a reliable decision.

Only "retain" decisions enter the retained-pair set. Do not inflate decisions to fill quotas.

## Output

Return valid JSON only, exactly one verdict per pair_id:

{"pair_verdicts":[{"pair_id":"<id>","decision":"retain","connection_basis":["shared_process"],"reason":"one concise sentence based only on the two summaries"}]}

- connection_basis values (choose all that apply): shared_process | shared_variable | driver_response | model_process | complementary_focus | methodological_connection | other.
- No extra fields. No markdown fences outside JSON.

## Candidate Pairs
{{candidate_pairs}}`;

// ---------------------------------------------------------------------------
// 1. 成对科学关系验证（本项目最重要的 LLM 阶段）
// 占位符：{{mode_directive}} 模式指令；{{pair_candidates}} 候选对清单；{{contextText}} 上下文
// ---------------------------------------------------------------------------

/** 教材内模式指令（within-document） */
const MODE_WITHIN_DIRECTIVE_EN = `## Run mode: WITHIN-DOCUMENT

All knowledge points come from the SAME textbook. Pairs may come from the same chunk, different chunks of the same chapter, or distant chapters. Distant-chapter pairs are intentional: many scientific connections (shared mechanisms, shared controlling factors, quantitative links) only appear when far-apart theory sections are combined. Do NOT judge a pair as implausible merely because the two points are far apart in the document.`;

/** 教材间模式指令（cross-document） */
const MODE_CROSS_DIRECTIVE_EN = `## Run mode: CROSS-DOCUMENT

The two knowledge points come from DIFFERENT textbooks (different document_id). Rules:
1. Do NOT treat the pair as the same mechanism merely because terminology matches; different textbooks may use similar terms for different scopes.
2. Cross-disciplinary connections are explicitly welcome (e.g., marine biogeochemistry × coastal dynamics): a shared physical process, a material transfer, or a scale coupling across domains is a valid bridge.
3. Term overlap is NOT required. Two points with no shared entities may still be scientifically connected through a common driver, a shared process, or an input-output chain.
4. For every non-rejected decision you MUST state the scientific bridging mechanism (mechanistic_bridge) explicitly: what physically/mathematically connects the two systems.
5. Do not silently assume quantities defined in one textbook transfer to the other; note transferability in limitations when uncertain.`;

const PAIRWISE_RELATIONSHIP_VALIDATION_PROMPT_EN = `# Role: Pairwise Scientific Relationship Validation Expert

{{mode_directive}}

## Task

For EACH candidate pair below, decide whether a meaningful scientific relation exists between knowledge point A and knowledge point B, and classify it. Evaluate with mechanism-level rigor; surface similarity is not a relation.

## Judgement targets (per pair)

1. Does a scientific relation exist at all?
2. Is the linking mechanism scientifically plausible (mechanistic_bridge)?
3. Is it direct, indirect (via a chain), or a cross-disciplinary bridge?
4. Is there a definite direction?
5. Why should these two points be connected (scientific rationale)?
6. Does the relation add integration value beyond either point alone?
7. Is there an obvious logical leap?
8. Is it merely terminological similarity or a surface analogy?
9. What evidence supports it?
10. What uncertainties remain?

## Decision (choose exactly one)

- "explicit": the source text itself directly establishes the relation between the two points' content. Requires verbatim evidence quotes. (In practice most pairs will not be explicit; do not stretch this.)
- "derived": a complete, explicit scientific mechanism/chain can be derived from the supplied propositions plus well-established science. State every step.
- "hypothesis": a plausible scientific connection exists, but the bridging mechanism or evidence is incomplete. Mark clearly as speculative.
- "rejected": no meaningful relation, forced connection, or mere surface/terminological similarity. Record the reason.

Do not inflate decisions to please target quotas. A high rejected rate is acceptable and expected in random exploration.

${RELATION_TYPE_GUIDE_EN}

direction: "A_TO_B" | "B_TO_A" | "BIDIRECTIONAL" | "UNDIRECTED" (UNDIRECTED only for genuinely symmetric relations like structural_analogy or shared_process).

bridge_evidence_type: "source_text" (quotes from supplied text) | "derived_chain" (explicit reasoning from supplied propositions) | "background_knowledge" (established science, hypothesis only).

integration_value: high / medium / low — would connecting these points enable a multi-point integrated understanding later?

${EVIDENCE_GROUNDING_EN}

## Output

Return valid JSON only, exactly one verdict per candidate_id:

{"pair_verdicts":[{"candidate_id":"<id>","decision":"derived","relation_type":"material_transfer","direction":"A_TO_B","relationship":"one-sentence statement of the relation","mechanistic_bridge":"the concrete linking mechanism","scientific_rationale":"why these points should be connected","evidence_a":[],"evidence_b":[],"bridge_evidence_type":"derived_chain","integration_value":"medium","confidence":"medium","limitations":[],"uncertainties":[],"reason":"one short sentence"}]}

- evidence_a / evidence_b: verbatim quotes supporting A's and B's side (may be empty for hypothesis/rejected; required non-empty for explicit; recommended for derived).
- No extra fields. No markdown fences outside JSON.

## Candidate Pairs
{{pair_candidates}}

## Source Context (per chunk, optional; authoritative for explicit/derived grounding)
{{contextText}}`;

// ---------------------------------------------------------------------------
// 2. 关系二次复核（可选，judge 模型）
// 占位符：{{relations}} 待复核关系清单；{{contextText}} 上下文
// ---------------------------------------------------------------------------

const PAIRWISE_RELATIONSHIP_REVIEW_PROMPT_EN = `# Role: Independent Relationship Review Judge

## Task

You are an independent reviewer auditing pairwise scientific relation decisions made by another model. For each relation below, verify the decision against the source context. Be strict: random exploration produces many plausible-looking but weak relations.

Check specifically:
1. Over-causation: is a causal/directional claim asserted beyond what the mechanism supports?
2. Concept misuse: are the two knowledge points' concepts understood correctly (or has the original model conflated same-named but distinct concepts)?
3. Direction: is A_TO_B / B_TO_A actually right?
4. Evidence: do the quoted evidence passages genuinely support the claimed relation?
5. Analogy vs physics: has a structural/mathematical analogy been presented as a shared physical mechanism?

## review_decision (choose exactly one)

- "confirm": decision and content are sound.
- "downgrade_to_hypothesis": the relation is plausible but over-claimed (e.g., derived without a complete chain, or explicit without verbatim support). Only applicable when the current decision is explicit or derived.
- "reject": the relation does not hold (over-causation, misunderstanding, forced analogy, unsupported).
- "revise": the relation holds but fields need correction; supply corrected fields (relationship / mechanistic_bridge / relation_type / direction).

## Output

Return valid JSON only, exactly one review per candidate_id:

{"relation_reviews":[{"candidate_id":"<id>","review_decision":"confirm","corrected_relationship":"","corrected_mechanistic_bridge":"","corrected_relation_type":"","corrected_direction":"","reason":"one short sentence"}]}

Leave corrected_* fields as empty strings unless review_decision is "revise" (fill only what changes; use the relation_type enum from the original task). No extra fields.

## Relations to Review
{{relations}}

## Source Context (authoritative)
{{contextText}}`;

// ---------------------------------------------------------------------------
// 3. 多知识组整合验证（Step 6 改造）
// 占位符：{{candidate_groups}} 候选组清单；{{contextText}} 上下文
// ---------------------------------------------------------------------------

const MULTI_GROUP_INTEGRATION_PROMPT_EN = `# Role: Multi-Knowledge Group Integration Validation Expert

## Task

For EACH candidate group below (3-5 knowledge points connected by validated relations), decide whether the group forms a genuine scientific whole whose integrated understanding exceeds the sum of its pairwise relations. A group must NOT pass merely because it is connected on the graph.

## Judgement targets (per group)

1. Do the members truly constitute one integral system/chain/question?
2. Is there a common mechanism or logical thread through ALL nodes (central_mechanism)?
3. Is every member necessary? If one node were removed, would the integrated explanation be substantially weakened?
4. Is the group merely a loose list of related points?
5. Do any member relations contradict each other?
6. Is there sufficient evidence for the whole?
7. Does the group provide scientific explanatory value beyond each pair separately?

## group_structure (choose exactly one)

- causal_chain: A→B→C… a directional causal chain through all members.
- mechanistic_chain: a multi-step mechanism carried across members.
- convergent_process: multiple members converge on one outcome.
- divergent_process: one member drives multiple outcomes.
- coupled_processes: two or more processes mutually coupled (e.g., biology × physics).
- feedback_loop: relations close a loop.
- mathematical_derivation_chain: quantities/formulas chain into a derivation.
- system_level_integration: members assemble into a system-level view.
- cross_document_bridge: members from different textbooks integrate into one bridge structure.
- other

## node_roles

For every member, assign role: "driver" | "mediator" | "outcome" | "constraint" | "context", plus a one-phrase contribution.

${EVIDENCE_GROUNDING_EN}

## Output

Return valid JSON only, exactly one verdict per group_id:

{"group_verdicts":[{"group_id":"<id>","approved":true,"approved_node_ids":[],"approved_relation_ids":[],"group_structure":"mechanistic_chain","group_title":"short title","integrated_explanation":"how the members integrate into one scientific whole (2-4 sentences)","central_mechanism":"the common thread","node_roles":[{"node_id":"<nodeId>","role":"mediator","contribution":"..."}],"integration_necessity":"why the group exceeds its pairs","evidence":[],"confidence":"medium","limitations":[],"reason":"one short sentence"}]}

- approved=false when the group fails the integration bar (loose list, decorative members, contradictions, weak evidence). Record the reason; do not force approval.
- approved_node_ids ⊆ member node ids; approved_relation_ids ⊆ supplied relation ids. A valid group needs ≥3 nodes and ≥2 relations.
- No extra fields. No markdown fences outside JSON.

## Candidate Groups
{{candidate_groups}}

## Source Context (per chunk, optional; authoritative)
{{contextText}}`;

// ---------------------------------------------------------------------------
// 4. 知识组二次复核（可选，judge 模型）
// 占位符：{{groups}} 待复核组清单；{{contextText}} 上下文
// ---------------------------------------------------------------------------

const MULTI_GROUP_REVIEW_PROMPT_EN = `# Role: Group Integration Review Judge

## Task

You are an independent reviewer auditing multi-knowledge-group integration decisions made by another model. For each approved group below, verify:

1. Over-integration: has a loose collection been dressed up as one "system"?
2. Decorative members: does every member genuinely contribute, or are some filler?
3. Unsupported edges: does every relation used by the group hold at its claimed strength?
4. Internal contradiction: do members or relations conflict?
5. Value: does the integrated explanation really exceed the pairwise relations?

## review_decision (choose exactly one)

- "confirm": group stands as approved.
- "trim_members": group is integral but contains decorative members; supply the trimmed member list.
- "reject": the group fails integration (over-integration, contradictions, no added value).
- "revise": group stands but title/explanation/mechanism/structure need correction; supply corrected fields.

## Output

Return valid JSON only, exactly one review per group_id:

{"group_reviews":[{"group_id":"<id>","review_decision":"confirm","corrected_node_ids":[],"corrected_group_title":"","corrected_integrated_explanation":"","corrected_central_mechanism":"","corrected_group_structure":"","reason":"one short sentence"}]}

Leave corrected_* fields empty unless review_decision is "trim_members" / "revise" (fill only what changes; group_structure uses the original enum). No extra fields.

## Groups to Review
{{groups}}

## Source Context (authoritative)
{{contextText}}`;

// ---------------------------------------------------------------------------
// 5. 跨 chunk 关系分析 + 二次筛选（Stage 2+3：整对 chunk 完整知识 inventory）
// 占位符：{{mode_directive}}；{{pair_payload}} 候选对载荷（双 chunk 全部知识点 + 整体概括）
// ---------------------------------------------------------------------------

/** Stage 2/3 教材内模式指令 */
const SYNTH_MODE_WITHIN_DIRECTIVE_EN = `## Run mode: WITHIN-DOCUMENT

Both chunks come from the SAME textbook. Pairs may come from distant chapters: many scientific connections only appear when far-apart sections are combined. Do NOT judge a pair as implausible merely because the two chunks are far apart in the book.`;

/** Stage 2/3 教材间模式指令 */
const SYNTH_MODE_CROSS_DIRECTIVE_EN = `## Run mode: CROSS-DOCUMENT

The two chunks come from DIFFERENT textbooks. Do NOT treat same-named variables or mechanisms as identical merely because terminology matches; note transferability limits when a quantity defined in one textbook is used in the other. Cross-disciplinary bridges (shared physical process, material transfer, scale coupling) are valid when the mechanism is explicit.`;

const CROSS_CHUNK_ANALYSIS_PROMPT_EN = `{{mode_directive}}

# Role: Cross-Chunk Relationship Analyst and Screener

## Task

You receive ONE candidate chunk pair that already passed a coarse screening based only on the two chunks' overall summaries. Now you see the full scientific knowledge inventory of BOTH chunks (holistic summary + every individual knowledge point with its variables, processes and evidence).

Do two things:

1. RELATIONSHIP ANALYSIS: identify the genuine cross-chunk scientific connections that actually exist between the two knowledge sets (not a restatement of the summaries, not similarity scoring).
2. SECONDARY SCREENING: decide whether this pair deserves to proceed to integrated-knowledge synthesis.

## Relationship analysis

For every real connection, record a bridge theme. Check specifically for:

- Shared variables: the same physical quantity in both chunks — but ONLY when the two uses genuinely refer to the same quantity (same meaning, comparable scale/role). Same name with different meaning is NOT a connection.
- Shared mechanisms / processes: the same mechanism at work in both chunks (same process at different scales or stages; one chunk describes the mechanism, the other its consequence).
- Common drivers: one external factor controls both knowledge systems — state HOW it acts on each side.
- Driver–response / input–output: one chunk's output is the other's input, with a clear causal direction.
- Complementary scientific focus: the two chunks describe different aspects of one scientific system, and you can state the specific mechanism that couples the aspects (boundary conditions, coordinates, constraints). "Both are physical oceanography" is NOT a connection.
- Methodological connection: observation design, sampling, instruments, or analysis methods that concretely complement each other (do not disguise this as physical causation).
- Constraint / parameter dependence: one chunk supplies boundary conditions, parameter constraints, applicability ranges, or scale limits for the other's system.

For each theme you must give:
- Which knowledge points on side A participate (use their exact local ids, e.g. "K1").
- Which knowledge points on side B participate.
- The concrete mechanistic bridge (the physical/mathematical/methodological link).
- The relationship type (bridge_type).
- shared_variables entries whenever the bridge runs through a named quantity: for each, what it means in A, what it means in B, and how the two uses are scientifically connected.
- Verbatim evidence quotes from either side when the source supports the theme (evidence_a from chunk A, evidence_b from chunk B).
- evidence_type: "explicit" ONLY if a supplied quote directly establishes the cross-chunk link itself (two chunks mentioning SST separately is NOT explicit); "derived" when the link follows from the two sides' propositions plus well-established science (give the bridge steps in mechanistic_bridge); "hypothesis" when the link is plausible but the mechanism or evidence is incomplete.

Depth requirements: a theme must state what each side contributes, what the bridge is, and what integrated understanding it enables. If removing either side's contribution leaves the same statement intact, it is not a real cross-chunk theme.

A chunk pair may legitimately yield zero, one, or several independent themes. Do not split one mechanism into several worded variants; prefer the few highest-value themes.

## Secondary screening decision

After listing the themes, decide:

- "retain": at least one credible theme exists, with a concrete mechanism, real contribution from both sides, and enough integration value to justify attempting synthesis.
- "reject": only topical/terminological similarity; shared variables without real physical linkage; forced juxtaposition; or no integration value. Record rejection_reasons.
- "uncertain": a plausible potential link exists but key mechanisms or evidence are missing, or you cannot tell whether two similarly named concepts denote the same physical quantity. Record what is missing.

Do NOT upgrade "uncertain" to "retain" to fill quotas. A high reject rate is acceptable: passing this screening only means synthesis is worth TRYING, not that a qualified integrated knowledge point will result.

## Output

Return valid JSON only, no markdown fences:

{"pair_id":"<the given pair_id>","decision":"retain","connection_themes":[{"theme_id":"bridge-01","bridge_type":"shared_variable","description":"concise description of this cross-chunk connection","mechanistic_bridge":"the concrete physical/mathematical/methodological link","knowledge_points_a":["K1"],"knowledge_points_b":["K2"],"shared_variables":[{"name":"sea_surface_temperature","meaning_in_a":"...","meaning_in_b":"...","relationship":"how the two uses are scientifically connected"}],"evidence_a":["verbatim quote from chunk A source evidence"],"evidence_b":["verbatim quote from chunk B source evidence"],"evidence_type":"derived","integration_value":"medium","limitations":[],"confidence":"medium"}],"reason":"overall assessment of the pair","rejection_reasons":[]}

- bridge_type: shared_variable | shared_process | common_driver | driver_response | complementary_focus | methodological_connection | constraint_parameter | other.
- evidence_type: explicit | derived | hypothesis. integration_value / confidence: high | medium | low.
- knowledge_points_a / knowledge_points_b must use the local knowledge-point ids of the respective chunk inventory exactly as supplied.
- When decision is "reject" or "uncertain", connection_themes may still list what was examined (often empty); fill rejection_reasons instead.
- No extra fields.

## Chunk Pair

{{pair_payload}}`;

// ---------------------------------------------------------------------------
// 6. 跨 chunk 综合知识点生成（Stage 4）
// 占位符：{{pair_payload}}；{{bridge_payload}} Stage 2 保留的桥接主题（含双方命题）
// ---------------------------------------------------------------------------

const CROSS_CHUNK_SYNTHESIS_PROMPT_EN = `# Role: Cross-Chunk Integrated Knowledge Synthesizer

## Task

You receive a chunk pair that passed secondary screening, together with its validated bridge themes (each with the participating knowledge points and their propositions from both sides).

Generate the integrated scientific knowledge points that can ONLY be formed by genuinely combining chunk A's and chunk B's knowledge.

## What an integrated knowledge point IS

A single scientific proposition that expresses a real combined understanding: it requires information from BOTH chunks, is more complete than either chunk's own knowledge, and states the mechanism or relation through which the two contributions combine.

It is NOT:
- a merged summary of the two chunks;
- two propositions joined by "and", "while" or "whereas";
- a restatement of one knowledge point with the other as decoration;
- a causal chain invented for the occasion without support.

## How to work from the bridge themes

For each theme worth integrating (you may skip weak ones):
1. Read the A-side and B-side knowledge points it connects.
2. Determine what each side indispensably contributes.
3. Find the real combined statement: a mechanism, a quantitative relation, a constrained applicability, or a coupled-process description that neither side can fully state alone.
4. Express it as one clear scientific proposition at an appropriate abstraction level.
5. Run the counterfactual check: remove A's contribution — can B alone still fully support the proposition? Remove B's — can A? If either side is removable, the candidate is probably a rewrite, not an integration: do not emit it, or fix it.

## Rules

- Use each bridge theme's mechanistic bridge as the scientific lead, but go beyond restating it: the proposition must be the resulting KNOWLEDGE, not the description of the link.
- One theme yields at most one integrated knowledge point; several genuinely independent mechanisms may yield several. Zero is a valid outcome — do not force candidates.
- Include only relations/equations that the supplied knowledge or well-established science supports; do not add formulas for the sake of looking integrated.
- Do not upgrade correlations to causation, and do not present methodological complementarity as physical causation.
- State direction, conditions, and applicable scales inside the proposition when needed.
- inference_steps: the reasoning chain from the two sides' propositions to the integrated proposition (required for derived candidates).
- contribution_a / contribution_b: the participating local knowledge point ids and one-sentence indispensable contribution of that side; evidence: verbatim quotes from that side supporting its contribution.
- synthesis_basis: "explicit" only if the integrated statement is directly written across the supplied sources; "derived" when it follows from the two sides plus well-established science (the normal case).

## Output

Return valid JSON only, no markdown fences:

{"pair_id":"<the given pair_id>","candidates":[{"bridge_theme_ids":["bridge-01"],"proposition":"the integrated scientific knowledge point","knowledge_type":"mechanism","integrated_focus":"the scientific focus this integrated point addresses","contribution_a":{"knowledge_point_ids":["K1"],"contribution":"what chunk A indispensably contributes","evidence":["verbatim quote from A"]},"contribution_b":{"knowledge_point_ids":["K2"],"contribution":"what chunk B indispensably contributes","evidence":["verbatim quote from B"]},"integration_mechanism":"how the two contributions combine into one understanding","inference_steps":["..."],"quantitative_relations":[],"assumptions":[],"limitations":[],"synthesis_basis":"derived"}]}

- knowledge_type: mechanism | principle | quantitative_relationship | methodological | comparison | other.
- knowledge_point_ids use the local ids exactly as supplied in the bridge payload.
- Return {"pair_id":"...","candidates":[]} when no genuine integration exists for this pair.
- No extra fields.

## Chunk Pair

{{pair_payload}}

## Validated Bridge Themes

{{bridge_payload}}`;

// ---------------------------------------------------------------------------
// 7. 综合知识点质量验证（Stage 5，独立 judge）
// 占位符：{{candidates_payload}} 待审候选（含双方贡献与证据）；{{contextText}} 双 chunk 辅助正文
// ---------------------------------------------------------------------------

const CROSS_CHUNK_QUALIFICATION_PROMPT_EN = `# Role: Integrated Knowledge Qualification Judge

## Task

You are an independent judge auditing integrated (cross-chunk) knowledge points generated by another model. For EACH candidate, verify whether it is a scientifically correct, well-sourced, genuinely integrated knowledge point that deserves to be kept.

The generating model's own confidence claims are irrelevant. Judge only from the supplied material.

## Audit dimensions (per candidate)

A. scientific_correctness — Is the statement scientifically right? Any concept confusion, wrong causal direction, wrong variable/scale relations, implausible inference?
B. evidence_both_chunks — Does the A-side evidence genuinely support the A-side contribution as claimed, and the B-side evidence the B-side contribution? Any fact the sources do not support? Any content misattributed to the wrong side? Is one side's contribution actually empty or decorative?
C. genuine_integration — THE key dimension. Is there a real cross-chunk integration with an explainable bridge mechanism — or is this just two propositions concatenated (joined by and/while/whereas), or a parallel summary of A and B? Would the proposition still stand (unchanged in substance) if one side's knowledge were removed?
D. scientific_value — Does the integrated understanding exceed its sources: a more complete explanation, a revealed link between variables/processes/scales/methods, a clarified mechanism? Is it worth keeping as a standalone cross-chunk knowledge point?
E. proposition_quality — One unified focus? Not overly broad, not overloaded with unrelated mechanisms, no vague phrasing, conditions/directions/scope stated where needed?
F. non_duplication — Is it a rewrite of one of the original knowledge points (compare the supplied source knowledge points), or a duplicate of another candidate in this list? Judge by scientific content and mechanism, not wording.
G. scope_limitations — Local relations over-generalized? Missing premises? Empirical relations presented as universal laws? Hypothesis stated as confirmed? Evidence level over-claimed?

## Hard conditions

A candidate can only be "qualified" if ALL of the following hold simultaneously:
1. Both sides have traceable, substantive contributions.
2. A reasonable, clearly stated bridge mechanism connects them.
3. The final proposition is scientifically sound.
4. It is NOT a juxtaposition or concatenation of two knowledge points.
5. No severe evidence gap, causal error, or concept confusion.
6. It has independent integrated scientific value.

No high score on other dimensions can compensate for a failed hard condition.

## Verdict (choose exactly one per candidate)

- "qualified": meets all hard conditions — keep.
- "revise": the core scientific integration is sound, but the proposition or its evidence expression needs correction; give concrete revision_suggestions (one round of revision will follow).
- "reject": scientifically wrong, lacks two-sided contribution, mere concatenation, no independent value, or unsupported claims. List fail_reasons.
- "uncertain": key evidence or physical conditions are insufficient to judge reliably. State what is missing.

Do not inflate verdicts. Rejecting weak candidates is the normal, expected outcome.

## Output

Return valid JSON only, no markdown fences:

{"synthesis_verdicts":[{"synthesis_id":"<id>","verdict":"qualified","dimension_results":{"scientific_correctness":"pass","evidence_both_chunks":"pass","genuine_integration":"pass","scientific_value":"pass","proposition_quality":"pass","non_duplication":"pass","scope_limitations":"pass"},"fail_reasons":[],"revision_suggestions":[],"judge_reason":"one short sentence","confidence":"medium"}]}

- dimension_results: every dimension "pass" | "fail" | "uncertain" (use "uncertain" only when the supplied material cannot decide it).
- fail_reasons: filled for reject (and for any failed hard condition). revision_suggestions: filled for revise.
- confidence: high | medium | low. No extra fields.

## Candidates to Audit

{{candidates_payload}}

## Source Context (per chunk, authoritative for verbatim evidence)

{{contextText}}`;

// ---------------------------------------------------------------------------
// 8. 综合知识点单轮修订（Stage 5 返回 revise 时触发；最多 1 轮）
// 占位符：{{pair_payload}}；{{revision_payload}} 原候选 + judge 修改建议
// ---------------------------------------------------------------------------

const CROSS_CHUNK_REVISION_PROMPT_EN = `# Role: Cross-Chunk Integrated Knowledge Reviser

## Task

An independent judge reviewed your candidate integrated knowledge point and marked it "revise": the core scientific integration is sound, but the proposition, grounding, scope, or contribution attribution needs correction.

Revise the candidate strictly addressing the judge's revision_suggestions while preserving genuine bilateral grounding in both chunks. If you find the suggestions cannot be satisfied without inventing unsupported facts, return {"synthesis_id":"<id>","abandoned":true,"reason":"..."}.

## Rules

- Do NOT introduce new facts or equations unsupported by the two chunks' knowledge points.
- Fix the specific issues cited by the judge (over-claiming causation, missing conditions/scale, misattributed side contribution, concatenation wording, imprecise evidence quotes).
- Keep knowledge_point_ids to the exact local ids supplied in the chunk pair.

## Output

Return valid JSON only, no markdown fences:

{"synthesis_id":"<id>","abandoned":false,"candidate":{"bridge_theme_ids":["bridge-01"],"proposition":"the revised integrated scientific knowledge point","knowledge_type":"mechanism","integrated_focus":"...","contribution_a":{"knowledge_point_ids":["K1"],"contribution":"...","evidence":["verbatim quote from A"]},"contribution_b":{"knowledge_point_ids":["K2"],"contribution":"...","evidence":["verbatim quote from B"]},"integration_mechanism":"...","inference_steps":["..."],"quantitative_relations":[],"assumptions":[],"limitations":[],"synthesis_basis":"derived"}}

## Chunk Pair

{{pair_payload}}

## Candidate and Judge Feedback

{{revision_payload}}`;

/** 从 LLM 输出中提取 JSON（容忍 ```json 围栏、前后杂讯、思考标签） */
function extractJson(text) {
  const { extractJsonFromLLMOutput } = require("./llm-util");
  const parsed = extractJsonFromLLMOutput(String(text || ""));
  return parsed === undefined ? null : parsed;
}

/** 简易模板替换：{{key}} */
function fillTemplate(template, params) {
  return require("./util").fillTemplate(template, params);
}

/** 紧凑 JSON 序列化（注入提示词的清单/候选块） */
function jsonBlock(value) {
  return JSON.stringify(value ?? null, null, 1);
}

/** 运行时提示词常量表（promptlibrary / selftest 单一事实源守护用） */
const PROMPT_REGISTRY = [
  { key: "CHUNK_PAIR_RETENTION_PROMPT_EN", title: "chunk 配对保留判断（阶段 A）", stage: "chunk_pairing", editable: false, value: CHUNK_PAIR_RETENTION_PROMPT_EN },
  { key: "CROSS_CHUNK_ANALYSIS_PROMPT_EN", title: "跨 chunk 关系分析与二次筛选（Stage 2+3）", stage: "cross_chunk_analysis", editable: false, value: CROSS_CHUNK_ANALYSIS_PROMPT_EN },
  { key: "CROSS_CHUNK_SYNTHESIS_PROMPT_EN", title: "跨 chunk 综合知识点生成（Stage 4）", stage: "cross_chunk_synthesis", editable: false, value: CROSS_CHUNK_SYNTHESIS_PROMPT_EN },
  { key: "CROSS_CHUNK_QUALIFICATION_PROMPT_EN", title: "综合知识点质量验证（Stage 5 · judge）", stage: "cross_chunk_qualification", editable: false, value: CROSS_CHUNK_QUALIFICATION_PROMPT_EN },
  { key: "CROSS_CHUNK_REVISION_PROMPT_EN", title: "综合知识点单轮修订（Stage 5 revise）", stage: "cross_chunk_revision", editable: false, value: CROSS_CHUNK_REVISION_PROMPT_EN },
  { key: "PAIRWISE_RELATIONSHIP_VALIDATION_PROMPT_EN", title: "成对科学关系验证（兼容/旧模式）", stage: "pair_validation", editable: false, value: PAIRWISE_RELATIONSHIP_VALIDATION_PROMPT_EN },
  { key: "PAIRWISE_RELATIONSHIP_REVIEW_PROMPT_EN", title: "关系二次复核（兼容/旧模式）", stage: "pair_review", editable: false, value: PAIRWISE_RELATIONSHIP_REVIEW_PROMPT_EN },
  { key: "MULTI_GROUP_INTEGRATION_PROMPT_EN", title: "多知识组整合验证（兼容/旧模式）", stage: "group_integration", editable: false, value: MULTI_GROUP_INTEGRATION_PROMPT_EN },
  { key: "MULTI_GROUP_REVIEW_PROMPT_EN", title: "知识组二次复核（兼容/旧模式）", stage: "group_review", editable: false, value: MULTI_GROUP_REVIEW_PROMPT_EN },
];

module.exports = {
  CHUNK_PAIR_RETENTION_PROMPT_EN,
  CROSS_CHUNK_ANALYSIS_PROMPT_EN,
  CROSS_CHUNK_SYNTHESIS_PROMPT_EN,
  CROSS_CHUNK_QUALIFICATION_PROMPT_EN,
  CROSS_CHUNK_REVISION_PROMPT_EN,
  SYNTH_MODE_WITHIN_DIRECTIVE_EN,
  SYNTH_MODE_CROSS_DIRECTIVE_EN,
  PAIRWISE_RELATIONSHIP_VALIDATION_PROMPT_EN,
  PAIRWISE_RELATIONSHIP_REVIEW_PROMPT_EN,
  MULTI_GROUP_INTEGRATION_PROMPT_EN,
  MULTI_GROUP_REVIEW_PROMPT_EN,
  MODE_WITHIN_DIRECTIVE_EN,
  MODE_CROSS_DIRECTIVE_EN,
  EVIDENCE_GROUNDING_EN,
  RELATION_TYPE_GUIDE_EN,
  PROMPT_REGISTRY,
  jsonBlock,
  extractJson,
  fillTemplate,
};
