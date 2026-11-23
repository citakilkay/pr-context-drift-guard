import { z } from 'zod';
import type { Conflict, Proposal } from '../engine/index.ts';
import type { EvalCase, ExpectedHunk } from './cases.ts';
import type { ConflictLabelRow } from './conflict-labels.ts';
import type { LabelRow } from './labels.ts';
import type { CaseResult } from './score.ts';

/** A question about the answer keys or the labelling rules, answered on the review page; `owner` holds the answer once applied. */
export interface ReviewQuestion { id: string; question: string; options: string[]; agent: string; why: string; owner: string; ownerComment: string }
export const ReviewQuestionSchema = z.object({ id: z.string(), question: z.string(), options: z.array(z.string()).min(1), agent: z.string().default(''),
  why: z.string().default(''), owner: z.string().default(''), ownerComment: z.string().default('') });
/** One wording of an item and the runs that produced it: models word the same item (one id) differently. */
export interface ReviewVersion<T> { runs: string[]; item: T }
export interface ReviewCase { id: string; type: EvalCase['type']; split: string; title: string; body: string; quiet: boolean; expected: ExpectedHunk[];
  expectedHigher: ExpectedHunk[] }
/** Everything the review page shows: each label row with every version of its item, the cases they come from, and the questions. */
export interface ReviewData {
  name: string; generated: string; runs: string[]; cases: ReviewCase[];
  proposals: Array<{ row: LabelRow; versions: Array<ReviewVersion<Proposal>> }>;
  conflicts: Array<{ row: ConflictLabelRow; versions: Array<ReviewVersion<Conflict>> }>;
  questions: ReviewQuestion[];
}

const versionsOf = <T extends { id: string }>(runs: Array<{ id: string; results: CaseResult[] }>, caseId: string, id: string,
  pick: (r: CaseResult) => T[]): Array<ReviewVersion<T>> => {
  const out: Array<ReviewVersion<T>> = [];
  const byContent = new Map<string, ReviewVersion<T>>();
  for (const run of runs) {
    const result = run.results.find((r) => r.caseId === caseId);
    const item = result ? pick(result).find((x) => x.id === id) : undefined;
    if (!item) continue;
    const key = JSON.stringify(item);
    const seen = byContent.get(key);
    if (seen) seen.runs.push(run.id);
    else {
      const v = { runs: [run.id], item };
      byContent.set(key, v);
      out.push(v);
    }
  }
  return out;
};

/** The page's data. Runs are taken in the order given, so the first version is the one the label row was written from. */
export function reviewData(input: { name: string; generated: string; cases: EvalCase[]; labels: LabelRow[]; conflictLabels: ConflictLabelRow[];
  runs: Array<{ id: string; results: CaseResult[] }>; questions: ReviewQuestion[] }): ReviewData {
  const used = new Set([...input.labels.map((r) => r.case), ...input.conflictLabels.map((r) => r.case)]);
  return {
    name: input.name, generated: input.generated, runs: input.runs.map((r) => r.id),
    cases: input.cases.filter((c) => used.has(c.id)).map((c) => ({ id: c.id, type: c.type, split: c.split, title: c.title, body: c.body, quiet: c.quiet,
      expected: c.expected, expectedHigher: c.expectedHigher })),
    proposals: input.labels.map((row) => ({ row, versions: versionsOf(input.runs, row.case, row.proposal, (r) => r.proposals) })),
    conflicts: input.conflictLabels.map((row) => ({ row, versions: versionsOf(input.runs, row.case, row.conflict, (r) => r.conflicts) })),
    questions: input.questions,
  };
}

const ProposalAnswer = z.object({ case: z.string(), proposal: z.string(), label: z.enum(['correct', 'wrong', 'noise']),
  textOk: z.enum(['', 'yes', 'no']).default(''), pickOk: z.enum(['', 'yes', 'no']).default(''), comment: z.string().default('') });
const ConflictAnswer = z.object({ case: z.string(), conflict: z.string(), label: z.enum(['real', 'not']), pickOk: z.enum(['', 'yes', 'no']).default(''),
  comment: z.string().default('') });
const QuestionAnswer = z.object({ id: z.string(), answer: z.string(), comment: z.string().default('') });
/** The file the review page saves: only what the owner answered. */
export const ReviewAnswers = z.object({ name: z.string(), generated: z.string().optional(), labels: z.array(ProposalAnswer).default([]),
  conflicts: z.array(ConflictAnswer).default([]), questions: z.array(QuestionAnswer).default([]) });
export type ReviewAnswers = z.infer<typeof ReviewAnswers>;

/** The notes with the owner's comment as their last part, replacing an earlier one, so applying twice adds nothing. */
const withComment = (notes: string, comment: string) => {
  const kept = notes.replace(/(?:^| \| )owner: .*$/, '');
  const text = comment.replace(/\s+/g, ' ').trim();
  return text === '' ? kept : kept === '' ? `owner: ${text}` : `${kept} | owner: ${text}`;
};

/**
 * Writes the owner's answers into the owner's columns (label, text_ok, pick_ok) and the questions' `owner` field, and their comments
 * into the notes after the agent's. Throws on an answer for a row or question that doesn't exist, or a value a question doesn't take:
 * an answer must never be dropped quietly.
 */
export function applyAnswers(state: { labels: LabelRow[]; conflictLabels: ConflictLabelRow[]; questions: ReviewQuestion[] }, answers: ReviewAnswers):
  { labels: LabelRow[]; conflictLabels: ConflictLabelRow[]; questions: ReviewQuestion[]; counts: { labels: number; conflicts: number; questions: number } } {
  const missing: string[] = [];
  const byLabel = new Map(answers.labels.map((a) => [`${a.case}/${a.proposal}`, a]));
  const byConflict = new Map(answers.conflicts.map((a) => [`${a.case}/${a.conflict}`, a]));
  const byQuestion = new Map(answers.questions.map((a) => [a.id, a]));
  for (const k of byLabel.keys()) if (!state.labels.some((r) => `${r.case}/${r.proposal}` === k)) missing.push(k);
  for (const k of byConflict.keys()) if (!state.conflictLabels.some((r) => `${r.case}/${r.conflict}` === k)) missing.push(k);
  for (const k of byQuestion.keys()) if (!state.questions.some((q) => q.id === k)) missing.push(k);
  if (missing.length > 0) throw new Error(`The answers name rows or questions the eval doesn't have: ${missing.join(', ')}.`);
  for (const q of state.questions) {
    const a = byQuestion.get(q.id);
    if (a && !q.options.includes(a.answer)) throw new Error(`"${a.answer}" isn't an answer to ${q.id}; it takes ${q.options.join(' or ')}.`);
  }
  const labels = state.labels.map((r) => {
    const a = byLabel.get(`${r.case}/${r.proposal}`);
    return a ? { ...r, label: a.label, textOk: a.textOk, pickOk: a.pickOk, notes: withComment(r.notes, a.comment) } : r;
  });
  const conflictLabels = state.conflictLabels.map((r) => {
    const a = byConflict.get(`${r.case}/${r.conflict}`);
    return a ? { ...r, label: a.label, pickOk: a.pickOk, notes: withComment(r.notes, a.comment) } : r;
  });
  const questions = state.questions.map((q) => {
    const a = byQuestion.get(q.id);
    return a ? { ...q, owner: a.answer, ownerComment: a.comment.replace(/\s+/g, ' ').trim() } : q;
  });
  return { labels, conflictLabels, questions, counts: { labels: byLabel.size, conflicts: byConflict.size, questions: byQuestion.size } };
}

/** The data inside a script element: `<` escaped, so no text from the repository can end the element or open a comment. */
const LINE_SEPARATORS = new RegExp(`[${String.fromCharCode(0x2028)}${String.fromCharCode(0x2029)}]`, 'g');
const embed = (data: ReviewData) => JSON.stringify(data).replace(/</g, '\\u003c')
  .replace(LINE_SEPARATORS, (c) => `\\u${c.charCodeAt(0).toString(16)}`);

/** A self-contained page: no network, and repository text is only ever set as text. Answers keep in the browser until saved. */
export function renderReviewPage(data: ReviewData): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Eval review</title>
<style>${STYLE}</style>
</head>
<body>
<header class="bar">
  <div class="row"><h1>Eval review · <span id="name"></span></h1><button id="save" type="button">Save my answers</button></div>
  <div class="row"><span id="counts"></span><label class="check"><input type="checkbox" id="open-only"> Only what's still open</label>
    <input id="search" type="search" placeholder="Filter by case, path or words"></div>
  <div id="saved" class="saved" role="status"></div>
</header>
<main>
  <section class="intro">
    <p>Each item shows what the bot found, and the agent's suggestion with its reason. Pick your answer, or press <b>Agree with the agent</b>.
    Your answers keep in this browser as you go. When you're done, or want to stop, press <b>Save my answers</b>: it saves one file to your
    Downloads folder, and Claude writes it into the eval.</p>
    <ul>
      <li><b>Diagnosis</b>: <i>correct</i> if the statement really is wrong or incomplete after the PR; <i>wrong</i> if it still holds or the bot
        misread the change; <i>noise</i> if it isn't wrong but not worth a reviewer's time.</li>
      <li><b>Text OK as is</b>: would you accept the recommended option's text unchanged?</li>
      <li><b>Recommended pick right</b> (items with several options): is the option the bot recommends the right one?</li>
      <li><b>Conflicts</b>: <i>real</i> if the PR really contradicts a binding statement (a decision, rule or goal) of a higher doc.</li>
    </ul>
  </section>
  <section id="questions"><h2>Questions about the answer keys and the rules</h2></section>
  <section id="conflicts"><h2>Conflicts</h2></section>
  <section id="proposals"><h2>Proposals</h2></section>
</main>
<script type="application/json" id="review-data">${embed(data)}</script>
<script>${CLIENT}</script>
</body>
</html>
`;
}

const STYLE = String.raw`
:root { --bg: #f7f7f5; --card: #ffffff; --ink: #1d1d1b; --muted: #6b6b66; --line: #e2e1dc; --accent: #2f5fd0; --accent-ink: #ffffff;
  --before: #fbeaea; --after: #e8f5ea; --done: #2e7d4f; --part: #b26a00; --chip: #efeee9; }
@media (prefers-color-scheme: dark) { :root { --bg: #161615; --card: #1f1f1d; --ink: #ecebe6; --muted: #a3a29b; --line: #34332f; --accent: #7aa2ff;
  --accent-ink: #10131a; --before: #3a2324; --after: #1f3324; --done: #6fcf97; --part: #f2b45a; --chip: #2a2a27; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
.bar { position: sticky; top: 0; z-index: 2; background: var(--card); border-bottom: 1px solid var(--line); padding: 10px 16px; }
.row { display: flex; flex-wrap: wrap; gap: 10px 16px; align-items: center; justify-content: space-between; max-width: 1100px; margin: 0 auto; }
.row + .row { margin-top: 6px; }
h1 { font-size: 18px; margin: 0; }
h2 { font-size: 17px; margin: 28px 0 10px; }
main { max-width: 1100px; margin: 0 auto; padding: 0 16px 80px; }
.intro { color: var(--muted); }
.intro b, .intro i { color: var(--ink); }
#save { background: var(--accent); color: var(--accent-ink); border: 0; border-radius: 8px; padding: 8px 14px; font-weight: 600; cursor: pointer; }
#search { flex: 1 1 220px; max-width: 360px; padding: 6px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: var(--ink); }
.check { color: var(--muted); }
.saved { max-width: 1100px; margin: 6px auto 0; color: var(--done); font-size: 14px; }
.saved:empty { display: none; }
.case { margin: 22px 0 8px; padding-top: 10px; border-top: 2px solid var(--line); }
.case-title { display: flex; flex-wrap: wrap; gap: 8px; align-items: baseline; font-weight: 600; }
.case-key { color: var(--muted); font-size: 13px; margin-top: 4px; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; margin: 10px 0; }
.card.is-done { border-color: var(--done); }
.card-head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.card-title { font-weight: 600; flex: 1 1 300px; }
.chip, .badge { font-size: 12px; padding: 2px 8px; border-radius: 999px; background: var(--chip); color: var(--ink); white-space: nowrap; }
.muted { color: var(--muted); }
.badge { font-weight: 600; text-transform: capitalize; }
.status { font-size: 12px; font-weight: 700; margin-left: auto; }
.status.done { color: var(--done); } .status.part { color: var(--part); } .status.open { color: var(--muted); }
.reason, .why { margin: 8px 0; }
.why { color: var(--muted); font-size: 14px; }
.block { margin: 8px 0; }
.block-title, .edit-path, .runs { font-size: 12px; color: var(--muted); }
pre { margin: 2px 0 0; padding: 8px 10px; background: var(--bg); border: 1px solid var(--line); border-radius: 6px; white-space: pre-wrap;
  word-break: break-word; font: 13px/1.45 ui-monospace, Consolas, monospace; max-height: 360px; overflow: auto; }
.before pre { background: var(--before); } .after pre { background: var(--after); }
.option { border-left: 3px solid var(--line); padding-left: 10px; margin: 10px 0; }
.option.rec { border-left-color: var(--accent); }
.option-title { font-weight: 600; font-size: 14px; }
details { margin: 6px 0; } summary { cursor: pointer; color: var(--muted); font-size: 14px; }
.version { border-top: 1px dashed var(--line); padding-top: 6px; margin-top: 6px; }
.agent { margin: 10px 0 6px; padding: 8px 10px; border-radius: 6px; background: var(--chip); font-size: 14px; }
.agent-call { font-weight: 600; } .agent-why { color: var(--muted); }
.controls { display: flex; flex-wrap: wrap; gap: 8px 18px; align-items: center; margin-top: 8px; }
.choice { display: inline-flex; flex-wrap: wrap; gap: 4px; align-items: center; }
.choice-name { font-size: 13px; color: var(--muted); margin-right: 4px; }
button.opt, button.agree { border: 1px solid var(--line); background: var(--card); color: var(--ink); border-radius: 6px; padding: 4px 10px; cursor: pointer; font: inherit; font-size: 14px; }
button.opt[aria-pressed="true"] { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }
button.agree { border-style: dashed; }
button:disabled { opacity: .5; cursor: default; }
textarea.comment { width: 100%; margin-top: 8px; padding: 6px 8px; border: 1px solid var(--line); border-radius: 6px; background: var(--bg); color: var(--ink); font: inherit; font-size: 14px; resize: vertical; }
[hidden] { display: none !important; }
`;

// Browser code, kept free of template literals so it can live in this string.
const CLIENT = String.raw`
(function () {
  'use strict';
  var data = JSON.parse(document.getElementById('review-data').textContent);
  var KEY = 'drift-review:' + data.name + ':' + data.generated;
  var answers = {};
  try { answers = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (e) { answers = {}; }
  function persist() { try { localStorage.setItem(KEY, JSON.stringify(answers)); } catch (e) { /* storage off: answers stay in this page */ } }
  document.getElementById('name').textContent = data.name;

  var casesById = {};
  data.cases.forEach(function (c) { casesById[c.id] = c; });
  function agentOf(notes) {
    var m = /agent: (\w+)(?:, text_ok (yes|no))?(?:, pick_ok (yes|no))?: (.*?)(?: \| owner: .*)?$/.exec(notes || '');
    return m ? { label: m[1], textOk: m[2] || '', pickOk: m[3] || '', why: m[4] } : null;
  }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  }
  function at(x) { return x.path + ':' + x.startLine + (x.endLine !== x.startLine ? '-' + x.endLine : ''); }
  function block(title, text, cls) {
    var w = el('div', 'block ' + (cls || ''));
    if (title) w.appendChild(el('div', 'block-title', title));
    w.appendChild(el('pre', null, text));
    return w;
  }

  // Answers already in the files count as given.
  data.proposals.forEach(function (p) {
    var k = 'p:' + p.row.case + '/' + p.row.proposal;
    if (!answers[k] && p.row.label) answers[k] = { label: p.row.label, textOk: p.row.textOk, pickOk: p.row.pickOk, comment: '' };
  });
  data.conflicts.forEach(function (c) {
    var k = 'c:' + c.row.case + '/' + c.row.conflict;
    if (!answers[k] && c.row.label) answers[k] = { label: c.row.label, pickOk: c.row.pickOk, comment: '' };
  });
  data.questions.forEach(function (q) {
    var k = 'q:' + q.id;
    if (!answers[k] && q.owner) answers[k] = { answer: q.owner, comment: q.ownerComment || '' };
  });

  var items = [];
  function done(it) {
    var a = answers[it.key];
    if (!a) return false;
    if (it.kind === 'q') return !!a.answer;
    if (!a.label) return false;
    if (it.kind === 'p' && !a.textOk) return false;
    if (it.needsPick && !a.pickOk) return false;
    return true;
  }
  function started(it) { var a = answers[it.key]; return !!(a && (a.label || a.answer || a.textOk || a.pickOk)); }

  function choice(it, field, values, name) {
    var wrap = el('div', 'choice');
    wrap.appendChild(el('span', 'choice-name', name));
    values.forEach(function (v) {
      var b = el('button', 'opt', v);
      b.type = 'button';
      b.setAttribute('data-value', v);
      b.addEventListener('click', function () {
        var a = answers[it.key] || (answers[it.key] = {});
        a[field] = a[field] === v ? '' : v;
        persist();
        refresh(it);
      });
      wrap.appendChild(b);
    });
    it.controls.push({ field: field, wrap: wrap });
    return wrap;
  }
  function agentBox(it) {
    var b = el('div', 'agent');
    var a = it.kind === 'q' ? (it.q.agent ? { label: it.q.agent, why: it.q.why } : null) : it.agent;
    if (!a) { b.textContent = 'No agent suggestion.'; return b; }
    var s = 'Agent suggests: ' + a.label;
    if (a.textOk) s += ' · text OK: ' + a.textOk;
    if (a.pickOk) s += ' · pick right: ' + a.pickOk;
    b.appendChild(el('div', 'agent-call', s));
    if (a.why) b.appendChild(el('div', 'agent-why', a.why));
    return b;
  }
  function agreeButton(it) {
    var b = el('button', 'agree', 'Agree with the agent');
    b.type = 'button';
    var has = it.kind === 'q' ? !!it.q.agent : !!it.agent;
    b.disabled = !has;
    b.addEventListener('click', function () {
      var prev = answers[it.key] || {};
      if (it.kind === 'q') answers[it.key] = { answer: it.q.agent, comment: prev.comment || '' };
      else answers[it.key] = { label: it.agent.label, textOk: it.kind === 'p' ? it.agent.textOk : '', pickOk: it.needsPick ? it.agent.pickOk : '', comment: prev.comment || '' };
      persist();
      refresh(it);
    });
    return b;
  }
  function commentBox(it) {
    var t = el('textarea', 'comment');
    t.rows = 1;
    t.placeholder = 'Comment (optional)';
    var a = answers[it.key];
    if (a && a.comment) t.value = a.comment;
    t.addEventListener('input', function () { var x = answers[it.key] || (answers[it.key] = {}); x.comment = t.value; persist(); });
    return t;
  }
  function head(it, badge, title) {
    var h = el('div', 'card-head');
    if (badge) h.appendChild(el('span', 'badge', badge));
    h.appendChild(el('span', 'card-title', title));
    it.status = el('span', 'status');
    h.appendChild(it.status);
    return h;
  }
  function options(card, list, recommended, why) {
    list.forEach(function (o, i) {
      var rec = recommended !== null && recommended === i;
      var ob = el('div', 'option' + (rec ? ' rec' : ''));
      ob.appendChild(el('div', 'option-title', o.letter + '. ' + o.title + (rec ? ' (recommended)' : '')));
      o.edits.forEach(function (e) {
        ob.appendChild(el('div', 'edit-path', at(e)));
        ob.appendChild(block('Before', e.before, 'before'));
        ob.appendChild(block('After', e.after, 'after'));
      });
      if (o.todo) ob.appendChild(block('To do (a person changes the code)', o.todo));
      card.appendChild(ob);
    });
    if (why) card.appendChild(el('p', 'why', 'Why the recommended option: ' + why));
  }
  function caseHeader(id) {
    var c = casesById[id];
    var h = el('div', 'case');
    var t = el('div', 'case-title');
    t.appendChild(el('span', 'chip', id));
    if (c) {
      t.appendChild(el('span', 'chip muted', c.type + ' · ' + c.split + (c.quiet ? ' · quiet' : '')));
      t.appendChild(el('span', null, c.title));
    }
    h.appendChild(t);
    if (c && c.body) {
      var d = el('details');
      d.appendChild(el('summary', null, 'PR description'));
      d.appendChild(el('pre', null, c.body.slice(0, 3000)));
      h.appendChild(d);
    }
    if (c) {
      var keys = c.expected.map(at).concat(c.expectedHigher.map(function (x) { return at(x) + ' (higher doc)'; }));
      if (keys.length) h.appendChild(el('div', 'case-key', 'Answer key: ' + keys.join(', ')));
    }
    return h;
  }
  function proposalCard(it) {
    var v = it.versions[0];
    var p = v ? v.item : null;
    var card = el('article', 'card');
    card.appendChild(head(it, it.row.level.replace('-', ' '), it.row.title));
    card.appendChild(el('p', 'reason', it.row.reason));
    if (p) {
      p.targets.forEach(function (t) { card.appendChild(block('Statement · ' + at(t), t.text)); });
      options(card, p.options.map(function (o, i) { return { letter: String.fromCharCode(65 + i), title: o.title, edits: o.edits, todo: o.todo }; }),
        p.recommended ? p.recommended.option : null, p.recommended ? p.recommended.why : '');
      card.appendChild(el('div', 'runs', p.kind + ' · from ' + v.runs.join(', ')));
      if (it.versions.length > 1) {
        var d = el('details', 'versions');
        d.appendChild(el('summary', null, (it.versions.length - 1) + ' other wording(s) of this item, from other runs'));
        it.versions.slice(1).forEach(function (w) {
          var b = el('div', 'version');
          b.appendChild(el('div', 'runs', w.runs.join(', ')));
          b.appendChild(el('div', 'option-title', w.item.title));
          b.appendChild(el('p', 'reason', w.item.reason));
          w.item.options.forEach(function (o) {
            o.edits.forEach(function (e) { b.appendChild(block('After · ' + at(e), e.after, 'after')); });
            if (o.todo) b.appendChild(block('To do', o.todo));
          });
          d.appendChild(b);
        });
        card.appendChild(d);
      }
    }
    card.appendChild(agentBox(it));
    var ctl = el('div', 'controls');
    ctl.appendChild(choice(it, 'label', ['correct', 'wrong', 'noise'], 'Diagnosis'));
    ctl.appendChild(choice(it, 'textOk', ['yes', 'no'], 'Text OK as is'));
    if (it.needsPick) ctl.appendChild(choice(it, 'pickOk', ['yes', 'no'], 'Recommended pick right'));
    ctl.appendChild(agreeButton(it));
    card.appendChild(ctl);
    card.appendChild(commentBox(it));
    return card;
  }
  function conflictCard(it) {
    var v = it.versions[0];
    var k = v ? v.item : null;
    var card = el('article', 'card');
    card.appendChild(head(it, it.row.tier, 'Conflict with ' + it.row.higherPath + ':' + it.row.higherLines));
    card.appendChild(el('p', 'reason', it.row.reason));
    if (k) {
      card.appendChild(block('Higher doc (' + k.tier + ') · ' + at(k.higher), k.higher.text));
      card.appendChild(block('What the PR changed · ' + at(k.lower), k.lower.text));
      var list = [{ letter: 'A', title: k.makeItFit.title, edits: k.makeItFit.edits, todo: k.makeItFit.todo }];
      if (k.planChanged) list.push({ letter: 'B', title: k.planChanged.title, edits: k.planChanged.edits, todo: k.planChanged.todo });
      var rec = k.recommended ? (k.recommended.option === 'plan-changed' ? 1 : 0) : null;
      options(card, list, rec, k.recommended ? k.recommended.why : '');
      card.appendChild(el('div', 'runs', 'From ' + v.runs.join(', ')));
    }
    card.appendChild(agentBox(it));
    var ctl = el('div', 'controls');
    ctl.appendChild(choice(it, 'label', ['real', 'not'], 'Conflict'));
    if (it.needsPick) ctl.appendChild(choice(it, 'pickOk', ['yes', 'no'], 'Recommended pick right'));
    ctl.appendChild(agreeButton(it));
    card.appendChild(ctl);
    card.appendChild(commentBox(it));
    return card;
  }
  function questionCard(it) {
    var card = el('article', 'card');
    card.appendChild(head(it, null, it.q.question));
    card.appendChild(agentBox(it));
    var ctl = el('div', 'controls');
    ctl.appendChild(choice(it, 'answer', it.q.options, 'Your answer'));
    ctl.appendChild(agreeButton(it));
    card.appendChild(ctl);
    card.appendChild(commentBox(it));
    return card;
  }

  var sections = { q: document.getElementById('questions'), c: document.getElementById('conflicts'), p: document.getElementById('proposals') };
  var headers = [];
  data.questions.forEach(function (q) {
    var it = { kind: 'q', key: 'q:' + q.id, q: q, controls: [], text: (q.id + ' ' + q.question).toLowerCase() };
    it.card = questionCard(it);
    sections.q.appendChild(it.card);
    items.push(it);
  });
  function grouped(list, kind, make, keyOf) {
    var byCase = {};
    var order = [];
    list.forEach(function (x) { if (!byCase[x.row.case]) { byCase[x.row.case] = []; order.push(x.row.case); } byCase[x.row.case].push(x); });
    order.sort();
    order.forEach(function (id) {
      var h = { el: caseHeader(id), items: [] };
      sections[kind].appendChild(h.el);
      headers.push(h);
      byCase[id].forEach(function (x) {
        var v = x.versions[0];
        var it = { kind: kind, key: kind + ':' + keyOf(x.row), row: x.row, versions: x.versions, controls: [], agent: agentOf(x.row.notes),
          needsPick: kind === 'p' ? (v ? v.item.options.length >= 2 : x.row.options >= 2) : !!(v && v.item.planChanged),
          text: (x.row.case + ' ' + x.row.title + ' ' + x.row.reason + ' ' + (x.row.path || x.row.higherPath || '')).toLowerCase() };
        it.card = make(it);
        sections[kind].appendChild(it.card);
        h.items.push(it);
        items.push(it);
      });
    });
  }
  grouped(data.conflicts, 'c', conflictCard, function (r) { return r.case + '/' + r.conflict; });
  grouped(data.proposals, 'p', proposalCard, function (r) { return r.case + '/' + r.proposal; });
  if (!data.questions.length) sections.q.hidden = true;

  var openOnly = document.getElementById('open-only');
  var search = document.getElementById('search');
  function visible(it) {
    var q = search.value.trim().toLowerCase();
    return !(openOnly.checked && done(it)) && (q === '' || it.text.indexOf(q) >= 0);
  }
  function filter() {
    items.forEach(function (it) { it.card.hidden = !visible(it); });
    headers.forEach(function (h) { h.el.hidden = h.items.every(function (it) { return it.card.hidden; }); });
  }
  function counts() {
    var parts = [['q', 'Questions'], ['c', 'Conflicts'], ['p', 'Proposals']].map(function (k) {
      var list = items.filter(function (it) { return it.kind === k[0]; });
      return k[1] + ' ' + list.filter(done).length + '/' + list.length;
    });
    document.getElementById('counts').textContent = parts.join(' · ');
  }
  function refresh(it) {
    var a = answers[it.key] || {};
    it.controls.forEach(function (c) {
      Array.prototype.forEach.call(c.wrap.querySelectorAll('button.opt'), function (b) { b.setAttribute('aria-pressed', String(a[c.field] === b.getAttribute('data-value'))); });
    });
    var ok = done(it);
    it.status.textContent = ok ? 'Done' : started(it) ? 'Not finished' : 'Open';
    it.status.className = 'status ' + (ok ? 'done' : started(it) ? 'part' : 'open');
    it.card.classList.toggle('is-done', ok);
    counts();
  }
  items.forEach(refresh);
  openOnly.addEventListener('change', filter);
  search.addEventListener('input', filter);

  document.getElementById('save').addEventListener('click', function () {
    var out = { name: data.name, generated: data.generated, labels: [], conflicts: [], questions: [] };
    items.forEach(function (it) {
      var a = answers[it.key];
      if (!a) return;
      if (it.kind === 'p' && a.label) out.labels.push({ case: it.row.case, proposal: it.row.proposal, label: a.label, textOk: a.textOk || '', pickOk: it.needsPick ? (a.pickOk || '') : '', comment: a.comment || '' });
      if (it.kind === 'c' && a.label) out.conflicts.push({ case: it.row.case, conflict: it.row.conflict, label: a.label, pickOk: it.needsPick ? (a.pickOk || '') : '', comment: a.comment || '' });
      if (it.kind === 'q' && a.answer) out.questions.push({ id: it.q.id, answer: a.answer, comment: a.comment || '' });
    });
    var file = 'review-answers-' + data.name + '.json';
    var blob = new Blob([JSON.stringify(out, null, 1)], { type: 'application/json' });
    var link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = file;
    document.body.appendChild(link);
    link.click();
    link.remove();
    document.getElementById('saved').textContent = 'Saved ' + out.questions.length + ' answer(s), ' + out.conflicts.length + ' conflict label(s) and '
      + out.labels.length + ' proposal label(s) to ' + file + ' in your Downloads folder. Tell Claude when you are done.';
  });
})();
`;
