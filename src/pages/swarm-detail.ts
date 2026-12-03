/**
 * Swarm detail — one declared group, member by member.
 *
 * The Swarms page is the index; this page answers "which agents are in it and
 * what are they doing right now". Each declared member is resolved against the
 * live fleet (see `src/swarm.ts`), so a member shows a real status, the tool it
 * is running and how long it has been in that state — or, honestly, that the
 * owner only declared it and the reader cannot find a session behind it.
 *
 * It is still a reader: nothing here can abort or retry an agent. To change what
 * a swarm does, talk to the session that declared it.
 */
import { statusLine } from "../status.ts";
import { memberState, progressText, stateGlyph, swarmProgress, swarmStatusStyle, visibleSwarms } from "../swarm.ts";
import type { MemberView } from "../swarm.ts";
import { formatAge, formatClock, padToWidth, truncateToWidth, visibleWidth } from "../text.ts";
import { field, section } from "./fields.ts";
import type { Dashboard, Page, PageRender } from "./types.ts";

const STATE_STYLE = {
	busy: "busy",
	idle: "idle",
	waiting: "ok",
	error: "err",
	gone: "dim",
	unknown: "muted",
} as const;

const LINK_NOTE: Record<NonNullable<MemberView["link"]>, string> = {
	key: "linked by key",
	file: "linked by session file",
	id: "linked by session id",
	name: "linked by name",
	model: "linked by model",
};

function heading(app: Dashboard, label: string, status: string): string {
	const t = app.theme;
	const left = `  ${t.style("swarm", "◆")} ${t.style("title", truncateToWidth(label, Math.max(8, app.width - 26), "…"))}`;
	const right = ` ${t.style(swarmStatusStyle(status as never), status.toUpperCase())} `;
	const gap = Math.max(1, app.width - visibleWidth(left) - visibleWidth(right));
	return truncateToWidth(`${left}${" ".repeat(gap)}${right}`, app.width, "");
}

function memberRow(app: Dashboard, member: MemberView): string {
	const t = app.theme;
	const state = memberState(member);
	const glyph = t.style(STATE_STYLE[state], stateGlyph(state));
	const name = padToWidth(t.style("value", truncateToWidth(member.name, 22, "…")), 22);
	const model = t.style("accent", padToWidth(truncateToWidth(member.model ?? "?", 20, "…"), 20));
	const live = member.live;
	const detail = live
		? `${t.style(STATE_STYLE[state], statusLine(live, app.tick))}${t.style(
				"dim",
				` · ${live.snap.tools} tools${typeof live.snap.contextPct === "number" ? ` · ctx ${Math.round(live.snap.contextPct)}%` : ""}`,
			)}${t.style("dim", ` · ${LINK_NOTE[member.link ?? "key"]}`)}`
		: t.style(
				"dim",
				`${member.declared ? `declared ${member.declared}` : "declared"} · no live session for this member`,
			);
	return truncateToWidth(`  ${glyph} ${name} ${model} ${detail}`, app.width, "…");
}

function emptyLines(app: Dashboard): string[] {
	const t = app.theme;
	return [
		"",
		t.style("title", "  No swarm selected."),
		"",
		t.style("muted", "  Press 3 for the swarm index, or declare one from a session:"),
		t.style("dim", '    pi.events.emit("dashboard:swarm", { label: "review pass", count: 3 })'),
	];
}

export const swarmDetailPage: Page = {
	id: "swarm",
	title: "Swarm",
	tab: false,
	hint: "one swarm",
	help: [
		{ keys: "↑ ↓", description: "move to the previous / next swarm" },
		{ keys: "o", description: "open the session that declared it" },
		{ keys: "esc", description: "back to the swarm index" },
	],
	render(app: Dashboard): PageRender {
		const t = app.theme;
		const swarm = app.selectedSwarm();
		if (!swarm) return { lines: emptyLines(app), subtitle: "swarm" };

		const snap = swarm.snap;
		const progress = swarmProgress(swarm);
		const owner = app.fleet.agents.find((a) => a.key === snap.ownerSessionKey);
		const lines: string[] = [];

		lines.push("");
		lines.push(heading(app, snap.label, snap.status));
		lines.push("");

		lines.push(
			field(
				t,
				"state",
				swarm.ended
					? `${snap.status} · ${progressText(progress) || "no member detail"}`
					: `${snap.status} · ${progressText(progress) || `${snap.count} agents declared`}`,
				app.width,
			),
		);
		lines.push(
			field(
				t,
				"agents",
				`${snap.count} declared · ${progress.declared} listed · ${progress.linked} linked to a live session` +
					(progress.tools ? ` · ${progress.tools} tool calls` : ""),
				app.width,
			),
		);
		lines.push(
			field(
				t,
				"owner",
				owner
					? `${owner.name} · ${statusLine(owner, app.tick)} · ${owner.model}`
					: `${snap.ownerName ?? snap.ownerSessionKey} (not reporting)`,
				app.width,
			),
		);
		if (snap.models.length) lines.push(field(t, "models", snap.models.join(", "), app.width));
		lines.push(
			field(
				t,
				"created",
				`${Number.isFinite(Date.parse(snap.createdAt)) ? formatClock(new Date(snap.createdAt)) : "?"} · ${formatAge(swarm.ageMs)} ago`,
				app.width,
			),
		);
		if (Number.isFinite(Date.parse(snap.updatedAt))) {
			lines.push(field(t, "updated", formatAge(Math.max(0, Date.now() - Date.parse(snap.updatedAt))) + " ago", app.width));
		}

		lines.push("");
		if (progress.declared === 0) {
			lines.push(section(t, "members"));
			lines.push(
				truncateToWidth(
					t.style(
						"muted",
						`  The owner declared a group of ${snap.count} without naming the members, so there is nothing to link.`,
					),
					app.width,
					"…",
				),
			);
			lines.push(
				truncateToWidth(
					t.style("dim", '  Declare them with members: [{ name, model, sessionKey? }] to see live progress here.'),
					app.width,
					"…",
				),
			);
		} else {
			lines.push(section(t, `members (${progress.declared} of ${progress.total})`));
			lines.push(
				truncateToWidth(
					t.style(
						"dim",
						// Columns line up with memberRow: 2 + glyph + space, then the padded cells.
						`    ${padToWidth("name", 22)} ${padToWidth("model", 20)} detail`,
					),
					app.width,
					"…",
				),
			);
			for (const member of swarm.members) lines.push(memberRow(app, member));
			const unlisted = progress.total - progress.declared;
			if (unlisted > 0) {
				lines.push(
					truncateToWidth(
						t.style("dim", `  ${unlisted} more agent${unlisted === 1 ? "" : "s"} declared but not listed by name`),
						app.width,
						"…",
					),
				);
			}
			if (progress.linked < progress.declared) {
				lines.push("");
				lines.push(
					truncateToWidth(
						t.style(
							"dim",
							"  Unlinked members are declarations only: the reader has no live session to attach to them.",
						),
						app.width,
						"…",
					),
				);
			}
		}

		lines.push("");
		lines.push(
			truncateToWidth(
				t.style("dim", "  ↑↓ other swarms · o open the owner · esc back to the index"),
				app.width,
				"…",
			),
		);

		const swarms = app.fleet.swarms.length;
		return { lines, subtitle: `swarm · ${snap.label}`, header: [t.style("dim", `  ${swarms} declared swarms in this fleet`)] };
	},
	handleKey(key, app): boolean {
		const swarm = app.selectedSwarm();
		switch (key.name) {
			case "esc":
				app.setPage("swarms");
				return true;
			case "up":
			case "down": {
				const visible = visibleSwarms(app.fleet.swarms, app.swarmFilter);
				const current = visible.findIndex((s) => s.snap.swarmKey === swarm?.snap.swarmKey);
				if (current < 0) return true;
				const next = visible[current + (key.name === "down" ? 1 : -1)];
				if (next) app.selectSwarm(next.snap.swarmKey);
				return true;
			}
			case "char":
				if (key.ch === "o") {
					if (!swarm) return true;
					if (app.fleet.groups.some((g) => g.key === swarm.snap.ownerSessionKey)) {
						app.openDetail(swarm.snap.ownerSessionKey);
					} else {
						app.notify("the owning session is not reporting any more", "warn");
					}
					return true;
				}
				return false;
			default:
				return false;
		}
	},
};
