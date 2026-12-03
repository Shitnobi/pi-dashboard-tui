/**
 * Page registry.
 *
 * The tab bar, the number shortcuts and the tab-cycle order all come from this
 * array — adding a page here is all it takes to get it into the UI.
 *
 * To add a page:
 *   1. create `src/pages/my-page.ts` exporting a `Page`
 *   2. import it and add it to `PAGES` below
 *   3. if it should be hidden (opened by other pages), set `tab: false`
 */
import { agentsPage } from "./agents.ts";
import { chatPage } from "./chat.ts";
import { detailPage } from "./detail.ts";
import { eventsPage } from "./events.ts";
import { helpPage } from "./help.ts";
import { settingsPage } from "./settings.ts";
import { swarmDetailPage } from "./swarm-detail.ts";
import { swarmsPage } from "./swarms.ts";
import type { Page } from "./types.ts";

export const PAGES: Page[] = [
	chatPage,
	agentsPage,
	eventsPage,
	swarmsPage,
	settingsPage,
	helpPage,
	// ---- new pages go here -------------------------------------------------
	swarmDetailPage, // hidden: opened with Enter on the Swarms page
	detailPage, // hidden: opened with Enter on the agents page
];

export const TAB_PAGES: Page[] = PAGES.filter((p) => p.tab);

export function createPages(): Page[] {
	return [...PAGES];
}

export function pageById(pages: Page[], id: string): Page | undefined {
	return pages.find((p) => p.id === id);
}

export function pageByShortcut(pages: Page[], shortcut: string): Page | undefined {
	return pages.find((p) => p.tab && p.shortcut === shortcut);
}
