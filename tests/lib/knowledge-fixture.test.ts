import { describe, it } from "node:test";
import assert from "node:assert";
import { createFixtureKnowledgeApi } from "@/lib/knowledge-fixture";

describe("knowledge fixture attachment references", () => {
  it("keeps files referenced by immutable version snapshots protected", async () => {
    const fixture = createFixtureKnowledgeApi();
    const article = await fixture.getArticle("example-sop");
    const name = "1700000000000-keg-washer.jpg";
    const input = {
      title: article.title,
      slug: article.slug,
      summary: article.summary,
      category: article.category,
      documentType: article.documentType,
      tags: article.tags,
      bodyMarkdown: `## Purpose\n\n![washer](kb:example-sop/${name})\n`,
    };

    await fixture.publishArticle(
      article.slug,
      input,
      "77777777-7777-4777-8777-777777777777"
    );
    await fixture.publishArticle(
      article.slug,
      { ...input, bodyMarkdown: "## Purpose\n\nNo current reference.\n" },
      "88888888-8888-4888-8888-888888888888"
    );

    const attachments = await fixture.listAttachments(article.slug);
    assert.strictEqual(
      attachments.find((attachment) => attachment.name === name)?.referenced,
      true
    );
    await assert.rejects(
      fixture.deleteAttachment(article.slug, name),
      /still referenced by the article or a saved version/
    );
  });

  it("does not let restored article edits mutate immutable snapshots", async () => {
    const fixture = createFixtureKnowledgeApi();
    const before = await fixture.getVersion("example-sop", "v001");
    const restored = await fixture.restoreVersion("example-sop", "v001");

    restored.tags.push("mutated");

    const after = await fixture.getVersion("example-sop", "v001");
    assert.deepStrictEqual(after.snapshot.tags, before.snapshot.tags);
  });
});
