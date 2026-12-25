export const meta = {
  name: 'question-fanout-audit',
  description: 'Investigate one topic via question-diverse agents, then one write-nothing adversarial verifier per QUESTION, on its top-ranked claim; a wave with dead verifiers is UNVERIFIED',
  whenToUse: 'An investigation or audit whose answers must be checked before they are used: one agent per distinct question, then one verifier per question. Agents that only search, read, build or compare do not need it. Field rules: claude-harness docs/multi-agent-field-rules.md; precedence and caps: claude-harness docs/adr/0001-verification-precedence.md.',
  phases: [
    { title: 'Investigate', detail: 'one agent per QUESTION — distinct aims, never replicas' },
    { title: 'Verify', detail: 'one write-nothing verifier per question (its top-ranked claim), plus one on the real entry point' },
  ],
}

// args: {
//   topic: string,                     // what this run is about (goes in every prompt)
//   questions: string[],               // DISTINCT aims — different entry points, methods, angles.
//                                      //   Never two agents with the same brief: agreement between
//                                      //   agents that share a brief is the correlated failure mode.
//   groundBrief?: string,              // shared HYPOTHESES. Investigators only -- deliberately NOT
//                                      //   given to verifiers, so a verifier re-derives rather than
//                                      //   inheriting the premise it is meant to break.
//   environment?: string,              // WHERE THINGS ARE and how to run them: paths, mounts, commands,
//                                      //   read-only boundaries. Goes to EVERY agent, verifiers included.
//                                      //   THIS FIELD EXISTS BECAUSE ITS ABSENCE COST A WHOLE WAVE.
//                                      //   Measured 2026-09-01: the verifier prompt was built from
//                                      //   `topic` alone, and that run's topic said "no local captures/
//                                      //   archive". The archive WAS readable, the groundBrief said so,
//                                      //   and verifiers never saw the groundBrief -- so a batch of them
//                                      //   concluded the data did not exist and returned BROKEN after
//                                      //   burning 240-second `find` timeouts. Environment facts are not
//                                      //   premises to be broken; withholding them does not decorrelate
//                                      //   anything, it just blinds the checker.
//                                      //   HAZARD, named by an independent Codex review: this is an
//                                      //   UNRESTRICTED string labelled "facts", inserted verbatim
//                                      //   into every verifier prompt, so it CAN smuggle a premise
//                                      //   ("the value is definitely 110") past the split it exists
//                                      //   to protect. The split is a convention, not an enforcement.
//                                      //   Keep this field to paths, commands and read-only
//                                      //   boundaries; anything a verifier could be asked to BREAK
//                                      //   belongs in groundBrief, where verifiers never see it.
//   entryPointQuestion?: string,       // end-to-end check via the REAL entry point (strongly recommended).
//                                      //   It is verified FIRST and survives any cap.
//   verifierBudget?: number,           // may LOWER the verifier count, never raise it. Default and HARD
//                                      //   CAP: one per question that returned claims (its top-ranked
//                                      //   claim) plus the entry point (docs/adr/0001,
//                                      //   #amendment-2026-10-12-one-verifier-per-question). A larger
//                                      //   request is clamped and logged. One verifier per CLAIM cost a
//                                      //   five-hour usage limit on 2026-09-02 (29 investigators asked for
//                                      //   1,069) and, uncapped again on 2026-10-12, put about 80 behind one
//                                      //   9-question inventory. Every claim NOT verified is logged and
//                                      //   returned in `unverified` — a wave is complete-as-run, never
//                                      //   complete-as-asked.
// }

if (!args || !args.topic || !Array.isArray(args.questions) || args.questions.length === 0) {
  throw new Error('args required: {topic, questions[], groundBrief?, entryPointQuestion?}')
}

// THE VERIFIER CAP, decided by the owner on the evening of 2026-10-12 (claude-harness
// docs/adr/0001-verification-precedence.md, #amendment-2026-10-12-one-verifier-per-question),
// after that afternoon's lift (#amendment-2026-10-12-caps-lifted) put about 80 verifiers
// behind one inventory: QUESTIONS ARE UNCAPPED, and each question gets ONE verifier, on its
// top-ranked claim — never one per claim. The entry point, when given, gets its own,
// first. verifierBudget may lower the count, never raise it; the tail is logged and
// returned as unverified. One checking wave at a time; say what it will spawn before
// launching it (docs/adr/0001, #amendment-2026-12-23-breadth-and-checking). An inline workflow
// written to get past this cap is a rule violation, not a loophole.

const PREMISE_RULE = `Treat every fact in this brief as a hypothesis, including counts and quoted file contents; only an ENVIRONMENT section, where there is one, is given as fact (say so first if one of its facts proves wrong). A premise that turns out to be wrong is a finding that OUTRANKS the task. Do not soften findings. Never run a state-mutating git command; scratch files go in a folder of your own under the session scratchpad (make it with mktemp -d: the other agents of this run share the parent), never the repo.`

const FINDINGS = {
  type: 'object', required: ['answer', 'claims'],
  properties: {
    answer: { type: 'string', description: 'Dense findings for this question' },
    // maxItems is load-bearing, not tidiness. Without it agents returned a
    // median of 37 claims each and a maximum of 51, because "each load-bearing
    // claim" reads as "everything you measured" — environment facts included.
    // Every claim becomes a verifier, so 29 investigators asked for 1,069 of
    // them and the run died on a usage limit with 119 back. See the Sizing
    // section of docs/overnight-agent-plan.md, corrected 2026-09-02.
    claims: {
      type: 'array', maxItems: 6, items: { type: 'string' },
      description: 'AT MOST 6 claims, ranked most load-bearing first. A claim is something that would change ' +
        'code, a document or a decision if it were false — NOT an environment fact you checked along the way. ' +
        'ONLY YOUR FIRST CLAIM gets an adversarial verifier (one per question, docs/adr/0001): put first the ' +
        'claim whose falsity would cost the most. The rest are reported as unverified. ' +
        'Put everything else in `answer`.'
    },
  },
}
const VERDICT = {
  type: 'object', required: ['verdict', 'evidence'],
  properties: {
    // UNVERIFIABLE as in implement-slices.js: without it, verifiers that could not find the data had to
    // answer BROKEN (measured 2026-09-01, the `environment` note above).
    verdict: { type: 'string', enum: ['HOLDS', 'PARTIALLY-BROKEN', 'BROKEN', 'UNVERIFIABLE'], description: 'UNVERIFIABLE only when what the claim is about cannot be reached; say what was tried' },
    evidence: { type: 'string', description: 'What was actually run/read; the defect if broken' },
  },
}

phase('Investigate')
const ground = args.groundBrief ? `\nGROUND BRIEF (hypotheses, not truth):\n${args.groundBrief}\n` : ''
// Environment reaches EVERY agent. See the `environment` note in the args block.
const env = args.environment ? `\nENVIRONMENT (where things are; facts, not hypotheses):\n${args.environment}\n` : ''
const briefs = args.questions.map((q, i) => `TOPIC: ${args.topic}${env}${ground}\nYOUR QUESTION (yours alone — answer THIS, not the general topic): ${q}\n${PREMISE_RULE}\nReturn via StructuredOutput.`)
log(`Dispatching ${briefs.length} question agents (started must equal ${briefs.length})…`)
const answers = await parallel(briefs.map((b, i) => () => agent(b, { label: `q${i + 1}`, phase: 'Investigate', schema: FINDINGS })))

// Accounting: started vs returned. A null is a dead agent, not a skippable item.
const dead = answers.map((a, i) => (a ? null : i + 1)).filter(Boolean)
if (dead.length) log(`WARNING: question agents died: q${dead.join(', q')} — their questions are UNANSWERED, not empty`)

// ONE PER QUESTION: each question's TOP-RANKED claim, in question order. Not
// flattened (2026-09-02: q1's fifty-one claims ate the whole budget) and no
// longer interleaved to every claim: a dead or empty question's slot is NOT
// handed to another question's lower-ranked claim, so no question is checked twice
// while another is checked not at all.
const perQuestion = answers.map((a, i) => (a ? a.claims.map((c) => ({ from: `q${i + 1}`, claim: c })) : []))
const top = perQuestion.map((q) => q[0]).filter(Boolean)
// The entry point goes FIRST: it is the only claim that exercises the real
// thing end to end, so it must survive any budget.
if (args.entryPointQuestion) top.unshift({ from: 'entry-point', claim: args.entryPointQuestion })
const emitted = [...(args.entryPointQuestion ? [top[0]] : []), ...perQuestion.flat()]

// Named claimBudget, not budget: `budget` is also a Workflow runtime hook.
const cap = top.length
const requested = Number.isInteger(args.verifierBudget) && args.verifierBudget >= 0 ? args.verifierBudget : cap
if (requested > cap) log(`verifierBudget ${requested} requested; CLAMPED to ${cap}: one per question${args.entryPointQuestion ? ', plus the entry point' : ''} (docs/adr/0001)`)
// The entry point survives any budget, zero included.
const claimBudget = Math.max(Math.min(requested, cap), args.entryPointQuestion ? 1 : 0)
const claims = top.slice(0, claimBudget)
const notSent = emitted.filter((c) => !claims.includes(c))
const dropped = notSent.length
// NO SILENT CAPS. A cap nobody is told about reads as "everything was checked",
// which is the same lie as a dead verifier reported as a pass.
log(`${emitted.length} claims emitted; verifying ${claims.length} (one per question${args.entryPointQuestion ? ', plus the entry point' : ''}` +
  `${claimBudget < cap ? `, budget ${claimBudget}` : ''})` + (dropped > 0 ? ` — ${dropped} NOT VERIFIED, returned as \`unverified\`` : ''))

phase('Verify')
// async, so that an agent() that throws at once is caught like one whose promise fails.
const ask = async (prompt, opts) => agent(prompt, opts)
const verdicts = await parallel(
  claims.map((c, i) => () =>
    ask(
      `TOPIC: ${args.topic}${env}\nYou are a WRITE-NOTHING adversarial verifier. You have ONE job: try to BREAK this single claim (from ${c.from}):\n"${c.claim}"\nDrive the real code/data yourself — do not trust any prior agent's report. ${c.from === 'entry-point' ? 'Specifically: exercise the REAL entry point end-to-end, not the internal functions others measured.' : ''}\nIf the claim rests on a test, check in a scratch copy that a one-line change to the code makes that test fail. A HOLDS verdict with evidence is as valuable as a break. ${PREMISE_RULE}\nReturn via StructuredOutput.`,
      { label: `verify:${c.from}#${i + 1}`, phase: 'Verify', schema: VERDICT }
    // agent() can THROW as well as return null (output that fails the schema five times, a stall on every
    // attempt); parallel() would then leave a bare null here and the accounting below would crash on it.
    ).catch(() => null).then((v) => ({ ...c, ...(v || { verdict: 'AGENT-DIED', evidence: 'verifier did not return' }) }))
  )
)

// A partly-failed verifier wave is worse than a failed one: never report confident-unverified.
const deadVerifiers = verdicts.filter((v) => v.verdict === 'AGENT-DIED')
const unreached = verdicts.filter((v) => v.verdict === 'UNVERIFIABLE')
// ADR 0001: every claim that was not verified is returned, whether no verifier was sent or the one sent settled nothing.
const unverified = [...notSent, ...claims.filter((c, i) => ['AGENT-DIED', 'UNVERIFIABLE'].includes(verdicts[i].verdict))]
const notHeld = verdicts.filter((v) => v.verdict === 'BROKEN' || v.verdict === 'PARTIALLY-BROKEN')
// VERIFIED means every checked claim HOLDS, and that something was checked.
const status = dead.length || deadVerifiers.length || unreached.length ? 'UNVERIFIED-PARTIAL'
  : claims.length === 0 ? 'UNVERIFIED-NOTHING-CHECKED'
    : notHeld.length ? 'CHECKED-NOT-ALL-HOLD' : 'VERIFIED'
if (dead.length || deadVerifiers.length) log(`Wave status: ${status} — ${dead.length} question agents and ${deadVerifiers.length} verifiers died. Treat ALL findings as unverified; resume with resumeFromRunId.`)
else if (status !== 'VERIFIED') log(`Wave status: ${status} — ${claims.length - unreached.length} claims were checked and ${notHeld.length} of them did not hold; ${unreached.length} could not be checked; see \`verdicts\`.`)

return {
  status,
  // `unverifiedClaims` is reported even when the wave is VERIFIED, because a
  // capped wave is complete-as-run and NOT complete-as-asked. Reporting only
  // `status` would let a budget cut read as full coverage.
  unverifiedClaims: unverified.length,
  unverified,
  started: { questions: briefs.length, verifiers: claims.length },
  returned: { questions: briefs.length - dead.length, verifiers: claims.length - deadVerifiers.length },
  answers: answers.map((a, i) => ({ question: args.questions[i], ...(a || { answer: 'AGENT DIED — unanswered' }) })),
  verdicts,
}
