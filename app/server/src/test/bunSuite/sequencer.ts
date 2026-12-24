import { BaseSequencer, type TestSpecification } from "vitest/node";
import { writeArtifact } from "./artifacts.ts";

export class RecordingSequencer extends BaseSequencer {
  override async sort(
    files: TestSpecification[],
  ): Promise<TestSpecification[]> {
    const sorted = await super.sort(files);
    // Vitest invokes sort after shard. Record membership before dispatch, not from final results.
    writeArtifact("dispatch.json", {
      dispatched: files.map((file) => file.moduleId),
      complete: true,
    });
    return sorted;
  }
}
