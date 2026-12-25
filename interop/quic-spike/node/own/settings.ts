/** The settings that the trial compares, by the name of the transport. */
import { startBbr } from "./bbr.ts";
import type { Setting } from "./connection.ts";
import { startCubic } from "./cubic.ts";
import { EARLY, KCP, startCareful, startCareless } from "./kcp.ts";
import { USUAL } from "./loss.ts";

export const SETTINGS: Record<string, Setting> = {
	own: { control: startBbr, rules: USUAL },
	ownc: { control: startCubic, rules: USUAL },
	/** The rate of BBR, and sent again as early as KCP does. */
	owne: { control: startBbr, rules: EARLY },
	/** The rules of KCP with nc=0 and nc=1. */
	ownk0: { control: startCareful, rules: KCP },
	ownk1: { control: startCareless, rules: KCP },
};
