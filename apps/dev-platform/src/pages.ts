// THROWAWAY: replaced by apps/platform in Phase 1
import type { CopyState } from '@nexus/contracts';
import type { DevEvent, Team } from './event.ts';
import type { Game, Submission } from './game.ts';

/** Text that is already HTML. Everything else is escaped. */
class Html {
  readonly text: string;

  constructor(text: string) {
    this.text = text;
  }
}

function html(parts: TemplateStringsArray, ...values: (Html | Html[] | string | number)[]): Html {
  const show = (value: Html | string | number) => (value instanceof Html ? value.text : escape(String(value)));
  return new Html(parts.reduce((text, part, index) => {
    const value = values[index - 1]!;
    return text + (Array.isArray(value) ? value.map(show).join('') : show(value)) + part;
  }));
}

const escape = (text: string) => text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

const STATES: Record<CopyState, string> = {
  creating: 'Being prepared',
  ready: 'Ready',
  asleep: 'Asleep. It wakes when you enter.',
  resetting: 'Being reset',
  failed: 'Not working. Press Enter Nexus to try again. If that does not help, press Reset.',
  deleted: 'Being removed',
};

/** What happened after a form was sent. */
export interface Notice {
  result: string;
  message: string;
}

export function describeSubmission(submission: Submission): Notice {
  const { result } = submission;
  switch (result) {
    case 'correct':
      return { result, message: `Correct. +${submission.points} points for ${submission.title}.` };
    case 'already_solved':
      return { result, message: `Your team already solved ${submission.title}.` };
    case 'wrong':
      return { result, message: 'That flag is not correct.' };
    case 'wrong_shape':
      return { result, message: 'Flags look like NEXUS{…}. Check that you copied all of it.' };
    case 'too_many':
      return { result, message: `Too many attempts. Try again in ${submission.retryAfter} seconds.` };
  }
}

function layout(title: string, body: Html): string {
  return html`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>${title}</title>
</head>
<body>
${body}
</body>
</html>
`.text;
}

const time = (date: Date) => `${date.toISOString().slice(11, 19)} UTC`;

export function homePage(
  { teams, challenges }: DevEvent,
  game: Game,
  states: Map<string, CopyState> | null,
  notice?: Notice,
): string {
  const stateOf = ({ copyId }: Team) => {
    if (!states) return 'Unknown. The controller does not answer.';
    const state = states.get(copyId);
    return state ? STATES[state] : 'Not started. Press Enter Nexus to start it.';
  };
  const teamSection = (team: Team) => html`
<section>
<h2>Team ${team.name}</h2>
<p>Your Nexus site: <strong>${stateOf(team)}</strong></p>
<form method="post" action="/enter" target="_blank" rel="noopener">
<input type="hidden" name="team" value="${team.slug}">
<button>Enter Nexus as ${team.name}</button> Opens in a new tab. The first time takes a few seconds.
</form>
<form method="post" action="/submit">
<input type="hidden" name="team" value="${team.slug}">
<p><label>Flag <input name="flag" size="40" autocomplete="off" spellcheck="false" placeholder="NEXUS{…}" required></label>
<button>Submit flag for ${team.name}</button></p>
</form>
<form method="post" action="/reset">
<input type="hidden" name="team" value="${team.slug}">
<p><label><input type="checkbox" name="sure" value="yes" required> I know that everything we changed inside Nexus will be lost. Our points stay.</label>
<button>Reset the Nexus site of ${team.name}</button></p>
</form>
</section>`;

  return layout('Nexus CTF, development page', html`<h1>Nexus CTF</h1>
<p><strong>Development page.</strong> There is no sign-in here: anybody who opens this page can play for either team.
Points are kept in memory and are lost when the page stops.</p>
${notice ? html`<p role="status" data-result="${notice.result}">${notice.message}</p>` : ''}
<h2>Challenges</h2>
<p>Each team has its own Nexus website. Its weaknesses hide flags, which look like NEXUS{…}. Find them and submit them below.</p>
<table>
<tr><th>Title</th><th>Points</th><th>Task</th>${teams.map(({ name }) => html`<th>${name}</th>`)}</tr>
${challenges.map(({ code, title, points, brief }) => html`<tr><td>${title}</td><td>${points}</td><td>${brief}</td>${
    teams.map((team) => html`<td>${game.hasSolved(team, code) ? 'Solved' : 'Not solved'}</td>`)}</tr>
`)}</table>
${teams.map(teamSection)}
<h2>Leaderboard</h2>
<table>
<tr><th>Rank</th><th>Team</th><th>Points</th><th>Last solve</th></tr>
${game.leaderboard().map(({ slug, rank, name, score, lastSolveAt }) => html`<tr data-team="${slug}"><td>${rank}</td><td>${name}</td><td>${score}</td><td>${lastSolveAt ? time(lastSolveAt) : '–'}</td></tr>
`)}</table>
<h2>Alerts</h2>
<p>On the real platform only organisers see these.</p>
${game.alerts.length === 0 ? html`<p>No alerts.</p>` : html`<ul>
${game.alerts.toReversed().map(({ kind, at, team, owner, title }) => html`<li data-kind="${kind}">${time(at)}: ${team} submitted a flag that belongs to ${owner} (${title}).</li>
`)}</ul>`}
<p><a href="/">Refresh this page</a></p>`);
}

/** Sends the pass on by itself. The button is for browsers without scripts. */
export function passPage(gatewayUrl: string, pass: string, nonce: string): string {
  return layout('Opening Nexus', html`<h1>Your Nexus site is ready</h1>
<form method="post" action="${gatewayUrl}/__gate/enter">
<input type="hidden" name="pass" value="${pass}">
<button>Continue to Nexus</button>
</form>
<script nonce="${nonce}">document.forms[0].submit()</script>`);
}

export function messagePage(message: string): string {
  return layout('Nexus CTF', html`<h1>Nexus CTF</h1>
<p>${message}</p>
<p><a href="/">Back to the development page</a></p>`);
}
