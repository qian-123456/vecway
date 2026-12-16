import { expect, it } from "vitest";
import { useComposer } from "../stores/composer";
import { insertLinkReference } from "./linkReference";

it("keeps the unsent draft and focuses only the originating conversation", () => {
	const id = "link-source";
	const before = useComposer.getState();
	try {
		before.setDraft(id, "Please review:");
		insertLinkReference("[Recording](</tmp/demo clip.mp4>)", id);
		insertLinkReference("[Report](https://example.org)", id);
		const { drafts, focusNonce } = useComposer.getState();
		expect(drafts[id]).toBe("Please review:\n[Recording](</tmp/demo clip.mp4>)\n[Report](https://example.org)\n");
		expect(focusNonce[id]).toBe(2);
	} finally {
		useComposer.setState(before, true);
	}
});
