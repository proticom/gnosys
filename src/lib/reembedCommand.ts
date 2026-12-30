import { embeddingMismatchMessage } from "./embeddingModels.js";
import { z } from "zod";
import { GnosysDB } from "./db.js";
import { GnosysEmbeddings } from "./embeddings.js";
import { backfillCentralDbEmbeddings } from "./embedDb.js";
import { getGnosysHome } from "./paths.js";
import type { GnosysResolver } from "./resolver.js";

export async function runReembedCommand(
  getResolver: () => Promise<GnosysResolver>,
  opts: { all?: boolean; limit?: string },
): Promise<void> {
  const limit = opts.limit === undefined ? undefined : z.coerce.number().int().positive().parse(opts.limit);
  const resolver = await getResolver();
  const embeddings = new GnosysEmbeddings(resolver.getStores()[0]?.path ?? getGnosysHome());
  const db = GnosysDB.openCentral();
  try {
    if (!db.isAvailable()) throw new Error(`Database unavailable: ${db.getUnavailableReason()}`);
    const modelId = await embeddings.getModelId();
    process.stdout.write(`Re-embedding with ${modelId}. Completed memories are saved after each batch. Search stays keyword-only while stored vectors need re-embedding.\n`);
    const result = await backfillCentralDbEmbeddings(db, embeddings, {
      mode: opts.all ? "all" : "pending",
      limit,
      onProgress: (current, total, id) => process.stdout.write(`\r  Embedding: ${current}/${total} - ${id}          `),
    });
    process.stdout.write(`\nRe-embed complete: ${result.embedded}/${result.total} memories embedded.\n`);
    const coverage = db.getEmbeddingCoverage(modelId);
    if (coverage.mismatched > 0) process.stdout.write(`${embeddingMismatchMessage(modelId, coverage.mismatched)}\n`);
  } catch (error) {
    console.error(`Re-embed failed: ${error instanceof Error ? error.message : String(error)}\nRun gnosys re-embed to resume.`);
    process.exitCode = 1;
  } finally {
    db.close();
    embeddings.close();
  }
}
