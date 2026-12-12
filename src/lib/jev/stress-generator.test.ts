import { describe, expect, it } from "vitest";
import { generateStressArchitectureBoard } from "./stress-generator";

describe("10,000-Node Stress Architecture Generator", () => {
  it("deterministically generates 10,000 nodes, ~15,000 edges, and 100 cluster frames inside world coordinate bounds", () => {
    const a = generateStressArchitectureBoard(10_000);
    const b = generateStressArchitectureBoard(10_000);

    expect(a.stats.nodeCount).toBe(10_000);
    expect(a.stats.frameCount).toBe(100);
    expect(a.stats.edgeCount).toBeGreaterThan(14_000);
    expect(a.stats.edgeCount).toBeLessThan(18_000);
    expect(a.stats.markdownCount).toBe(50);
    expect(a.stats.totalElements).toBe(a.stats.nodeCount + a.stats.edgeCount + a.stats.frameCount);

    // Deterministic output across runs
    expect(a.elements[0]).toEqual(b.elements[0]);
    expect(a.elements[10_000]).toEqual(b.elements[10_000]);

    // Well inside Skot's 100,000 coordinate limit
    expect(a.stats.worldWidth).toBeLessThan(40_000);
    expect(a.stats.worldHeight).toBeLessThan(30_000);
  });
});
