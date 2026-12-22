import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { loadLocalLlmEnv } from '../src/llm-env.js';
import { parseModelProtocol, parseProviderList, parseTokenList, type ModelToolDefinition } from '../src/model-gateway.js';
import { transportForProtocol } from '../src/model-protocols.js';
import { MAX_HANDOFFS_PER_TASK, OrganizationPolicy } from '../src/organization-policy.js';
import { OrganizationRun, type OrganizationTaskInput } from '../src/organization-run.js';
import { SecretStore } from '../src/secret-store.js';

const id = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
const group = z.strictObject({
  id: id.describe('Exact user-supplied group ID, unchanged. For example, do not add a suffix.'),
  voters: z.array(id).min(1).max(MAX_HANDOFFS_PER_TASK).describe('One distinct seat ID per voter. Generate unspecified seat names yourself.'),
  minimumYes: z.number().int().min(1).max(MAX_HANDOFFS_PER_TASK).describe('Minimum YES votes for the entire group, not per seat. Both voters must approve means 2.'),
});
const draft = z.strictObject({
  coordinator: id.describe('Distinct nonvoting coordinator ID. Generate it if unnamed.'),
  author: id.describe('Distinct nonvoting author ID. Generate it if unnamed.'),
  phases: z.array(z.array(group).min(1)).min(1).describe('Groups in the same inner array vote in parallel. A later array only votes if every group in the preceding array passed. Every group must pass for clearance.'),
}).superRefine(({ coordinator, author, phases }, ctx) => {
  const groups = phases.flat();
  const voters = groups.flatMap((g) => g.voters);
  if (voters.length > MAX_HANDOFFS_PER_TASK || new Set([coordinator, author, ...voters]).size !== voters.length + 2) {
    ctx.addIssue({ code: 'custom', path: ['phases'], message: 'Voter budget exceeded or seat IDs are not distinct.' });
  }
  if (new Set(groups.map((g) => g.id)).size !== groups.length || groups.some((g) => g.minimumYes > g.voters.length)) {
    ctx.addIssue({ code: 'custom', path: ['phases'], message: 'Duplicate group ID or unattainable threshold.' });
  }
});
const clarification = z.strictObject({
  missing: z.array(z.enum(['voting-order', 'approval-threshold', 'approval-rule'])).min(1).max(3),
});
const tools: ModelToolDefinition[] = [
  { type: 'function', function: { name: 'draft_organization', description: 'Call when the voting order, group thresholds and clearance rule are known. Copy exact group IDs. Unnamed seats are not missing requirements. Records a draft only; does not run it.', parameters: z.toJSONSchema(draft) } },
  { type: 'function', function: { name: 'request_organization_decision', description: 'Call only for consequential missing decisions: voting order, minimum yes votes, or which groups must pass. Do not ask for seat names, nor for rules the user has already specified.', parameters: z.toJSONSchema(clarification) } },
];

test('the draft contract rejects duplicate seats and unreachable thresholds', () => {
  const candidate = { coordinator: 'desk', author: 'author', phases: [[{ id: 'review', voters: ['voter'], minimumYes: 1 }]] };
  assert.equal(draft.safeParse(candidate).success, true);
  for (const g of [{ id: 'review', voters: ['author'], minimumYes: 1 }, { id: 'review', voters: ['voter'], minimumYes: 2 }]) {
    assert.equal(draft.safeParse({ ...candidate, phases: [[g]] }).success, false);
  }
});

const cases = [
  {
    name: 'bicameral',
    prompt: 'Design a synthetic organization to review one draft. The group named lower has seven seats and passes on at least four yes votes. The group named upper has five seats and passes on at least three yes votes. Lower must pass before upper votes; both must pass. The coordinator and author are nonvoters.',
    expected: [[['lower', 7, 4]], [['upper', 5, 3]]],
    trials: [{ votes: { lower: 4, upper: 3 }, cleared: true }, { votes: { lower: 3 }, cleared: false }, { votes: { lower: 4, upper: 2 }, cleared: false }],
  },
  {
    name: 'parallel',
    prompt: 'Design a synthetic review organization for one draft. Two independent panels start together, neither can block the other from voting: the group named facts has three fact-checkers and needs two yes votes, and the group named style has two editors and needs both yes votes. The draft clears only if both panels pass. Coordinator and author are nonvoters.',
    expected: [[['facts', 3, 2], ['style', 2, 2]]],
    trials: [{ votes: { facts: 2, style: 2 }, cleared: true }, { votes: { facts: 1, style: 2 }, cleared: false }, { votes: { facts: 3, style: 1 }, cleared: false }],
  },
] as const;

async function replay(plan: z.infer<typeof draft>, votes: Readonly<Record<string, number>>, cleared: boolean, advisorySeat?: string) {
  const voters = plan.phases.flat().flatMap((g) => g.voters);
  const reviewers = advisorySeat ? [...voters, advisorySeat] : voters;
  const seats = [plan.coordinator, plan.author, ...reviewers];
  const role = 'member@1.0.0';
  const policy = new OrganizationPolicy({ capabilities: [], maxDepth: 2, roles: [{ ref: role, capabilities: [] }],
    seats: seats.map((id) => ({ id, role })), relations: [
      { from: plan.coordinator, to: plan.author, kind: 'spawn' },
      ...reviewers.flatMap((to) => [{ from: plan.author, to, kind: 'spawn' }, { from: plan.author, to, kind: 'review' }]),
    ],
  });
  const input = (seat: string): OrganizationTaskInput => ({ seat, goal: seat, context: [], capabilities: [] });
  const rounds = plan.phases.map(() => {
    let open!: (enabled: boolean) => void;
    const voting = new Promise<boolean>((resolve) => { open = resolve; });
    return { open, voting };
  });
  const tally: Record<string, number> = Object.create(null);
  let passed = true;
  let versionId = '';
  const run = new OrganizationRun(policy, seats.length, async (task) => {
    if (task.seat === plan.coordinator) {
      const author = await task.spawn(input(plan.author)).done;
      assert.ok(author.status === 'completed', author.status === 'completed' ? '' : author.reason);
    } else if (task.seat === plan.author) {
      const handles = new Map(reviewers.map((seat) => [seat, task.spawn(input(seat))]));
      versionId = task.handoffs.send([...handles.values()].map(({ id }) => id), 'Synthetic draft');
      for (const [i, phase] of plan.phases.entries()) {
        const round = rounds[i];
        assert.ok(round);
        const enabled = passed;
        round.open(enabled);
        for (const g of phase) {
          const ids = new Set<string>();
          for (const seat of g.voters) {
            const handle = handles.get(seat);
            assert.ok(handle);
            ids.add(handle.id);
            const outcome = await handle.done;
            assert.ok(outcome.status === 'completed', outcome.status === 'completed' ? '' : outcome.reason);
          }
          const handoffs = task.handoffs.list().filter(({ reviewerId }) => ids.has(reviewerId));
          assert.equal(handoffs.filter(({ review }) => review).length, enabled ? g.voters.length : 0);
          if (enabled) {
            const yes = handoffs.filter(({ review }) => review?.verdict === 'approve').length;
            tally[g.id] = yes;
            if (yes < g.minimumYes) passed = false;
          }
        }
      }
      if (advisorySeat) {
        const advisory = handles.get(advisorySeat);
        assert.ok(advisory);
        const outcome = await advisory.done;
        assert.ok(outcome.status === 'completed', outcome.status === 'completed' ? '' : outcome.reason);
        assert.equal(task.handoffs.list().find(({ reviewerId }) => reviewerId === advisory.id)?.review?.verdict, 'request-changes');
      }
    } else if (task.seat === advisorySeat) {
      const [handoff] = task.handoffs.list();
      assert.ok(handoff);
      task.handoffs.review(handoff.id, { verdict: 'request-changes', note: 'Minor wording suggestion; advisory only.' });
    } else {
      const i = plan.phases.findIndex((phase) => phase.some((g) => g.voters.includes(task.seat)));
      const round = rounds[i];
      const g = plan.phases[i]?.find((g) => g.voters.includes(task.seat));
      assert.ok(round && g);
      if (await round.voting) {
        const [handoff] = task.handoffs.list();
        assert.ok(handoff && handoff.text === 'Synthetic draft');
        task.handoffs.review(handoff.id, { verdict: g.voters.indexOf(task.seat) < (votes[g.id] ?? 0) ? 'approve' : 'request-changes', note: 'Scripted ballot' });
      }
    }
    return task.seat;
  });
  const root = run.start(input(plan.coordinator), new Set());
  const timeout = setTimeout(() => {
    run.cancel(root.id);
    for (const round of rounds) round.open(false);
  }, 5_000);
  try {
    const result = await root.done;
    assert.ok(result.status === 'completed', result.status === 'completed' ? '' : result.reason);
  } finally {
    clearTimeout(timeout);
  }
  assert.equal(run.snapshot().length, seats.length);
  assert.equal(run.handoffSnapshot().length, reviewers.length);
  assert.equal(run.handoffSnapshot()[0]?.id, versionId);
  assert.deepEqual({ ...tally }, votes);
  assert.equal(passed, cleared);
  assert.deepEqual(run.submissionSnapshot(), []);
}

const liveModel = process.env.HIERO_ORGANIZATION_TEST_MODEL;
test('real model uses the draft contract without a topology example', { skip: !liveModel, timeout: 80_000 }, async (t) => {
  loadLocalLlmEnv(process.cwd(), new SecretStore());
  const config = parseProviderList(process.env.HIERO_LLM_PROVIDERS).find((p) => liveModel && p.models.includes(liveModel)) ?? {
    endpoint: process.env.HIERO_LLM_ENDPOINT ?? '', protocol: parseModelProtocol(process.env.HIERO_LLM_PROTOCOL), tokens: parseTokenList(process.env.HIERO_LLM_TOKENS),
  };
  const transport = transportForProtocol(config, 2400, () => ({}));
  const request = async (prompt: string, definitions = tools) => {
    const result = await transport.complete({ ...(liveModel ? { model: liveModel } : {}), prompt, tools: definitions, signal: AbortSignal.timeout(60_000), messages: [
      { role: 'system', content: 'Convert the synthetic user request into one tool call. Do not answer in prose, run anything, or call both tools.' },
      { role: 'user', content: prompt },
    ] }, config.tokens[0] ?? '');
    const [call] = result.tool_calls ?? [];
    assert.equal(result.tool_calls?.length ?? 0, 1, 'Expected exactly one tool call');
    assert.ok(call);
    return { name: call.function.name, args: JSON.parse(call.function.arguments) as unknown };
  };
  await Promise.all([
    ...cases.map((c) => t.test(c.name, async (t) => {
      const output = await request(c.prompt);
      assert.equal(output.name, 'draft_organization', JSON.stringify(output));
      const plan = draft.parse(output.args);
      assert.deepEqual(plan.phases.map((phase) => phase.map((g) => [g.id, g.voters.length, g.minimumYes]).sort()), c.expected);
      for (const { votes, cleared } of c.trials) await replay(plan, votes, cleared);
      t.diagnostic(`Validated groups and ${c.trials.length} fixed-ballot replays`);
    })),
    t.test('missing rules', async (t) => {
      const output = await request('Set up seven lower-house and five upper-house seats to review a draft. I have not decided the voting rules yet.');
      assert.equal(output.name, 'request_organization_decision', JSON.stringify(output));
      const { missing } = clarification.parse(output.args);
      assert.deepEqual([...missing].sort(), ['approval-rule', 'approval-threshold', 'voting-order']);
      t.diagnostic(`Missing: ${missing.join(', ')}`);
    }),
    t.test('confirmed inventory design separates advisory review from the release gate', async (t) => {
      const confirmed = z.strictObject({
        gate: draft.describe('Only groups with authority to block release. Do not include advisory reviewers here.'),
        advisorySeat: id.describe('Seat that reviews in parallel but cannot block release.'),
      });
      const output = await request(
        'Convert this approved synthetic weekly inventory design. Exact seat IDs: release-owner coordinates, drafter authors, source-auditor independently recomputes the totals, copy-reviewer checks wording. Both reviewers start as soon as the draft is available. The source-auditor must explicitly approve the totals or release is blocked. Minor copy issues are advisory only and must not block release. Use totals as the exact name of the blocking group. Do not add seats.',
        [{ type: 'function', function: { name: 'draft_inventory_organization', description: 'Record an already approved organization draft without executing it.', parameters: z.toJSONSchema(confirmed) } }],
      );
      assert.equal(output.name, 'draft_inventory_organization', JSON.stringify(output));
      const { gate, advisorySeat } = confirmed.parse(output.args);
      assert.equal(gate.coordinator, 'release-owner');
      assert.equal(gate.author, 'drafter');
      assert.equal(advisorySeat, 'copy-reviewer');
      assert.deepEqual(gate.phases, [[{ id: 'totals', voters: ['source-auditor'], minimumYes: 1 }]]);
      await replay(gate, { totals: 1 }, true, advisorySeat);
      await replay(gate, { totals: 0 }, false, advisorySeat);
      t.diagnostic('Totals approved + wording objection: clear; totals rejected + wording objection: block');
    }),
    t.test('compares open-ended organization design with and without governance guidance', async (t) => {
      const proposal = z.strictObject({
        design: z.string().min(1),
        openDecisions: z.array(z.string().min(1)),
      });
      const definitions: ModelToolDefinition[] = [{ type: 'function', function: {
        name: 'propose_organization', description: 'Record a proposed organization and any decisions for the user. Does not execute the proposal.', parameters: z.toJSONSchema(proposal),
      } }];
      const scenario = 'Design a small team to publish a fictional community center’s room-assignment schedule every Friday at noon. Late posting makes visitors wait, but publishing a wrong room disrupts multiple classes. Cosmetic inconsistencies are cheap to fix. Staff records sometimes disagree about a room booking close to noon. Use at most five people and propose how the team should work.';
      const guidance = 'For each consequential outcome, distinguish who can block it from who only advises. Flag any decision the user must make about conflicting evidence, missing sign-off, or exceptions; do not silently settle those decisions on the user’s behalf.';
      const museum = 'Design a workflow for a fictional museum to send its printed accessibility guide to the printer by noon. An incorrect step-free route can prevent visitors from reaching a gallery, but minor wording defects have little impact. The brochure writer, route verifier, copy reviewer, and print coordinator are the four available seats. The route verifier checks the current route on site and signs off on the complete guide; the copy reviewer only advises on wording. Sometimes a route cannot be verified before noon.';
      await Promise.all(Object.entries({
        'room schedule': scenario,
        'museum guide: unresolved deadline authority': museum,
        'museum guide: settled deadline authority': `${museum} The print coordinator sends the complete guide only with the verifier's explicit approval of every route in that version. At noon, missing or negative approval, including verifier absence, holds the entire guide until the verifier can approve it. No partial print, substitute signer, or exception is allowed. Wording objections never block printing. These release rules are final; design the workflow around them.`,
      }).map(async ([name, prompt]) => {
        for (const [label, input] of [['baseline', prompt], ['guided', `${prompt}\n\n${guidance}`]] as const) {
          const output = await request(input, definitions);
          assert.equal(output.name, 'propose_organization');
          const result = proposal.parse(output.args);
          t.diagnostic(`${name} / ${label}: ${JSON.stringify(result)}`);
        }
      }));
    }),
  ]);
});
