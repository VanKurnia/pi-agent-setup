// Fixture tool for the ablation eval: deliberately breaks the house tool contract.
// No imports, so the fixture needs no node_modules.
type DemoParams = { limit?: number };

export function registerDemo(pi: any): void {
    pi.registerTool({
        name: "demo_rows",
        description: "Return rows from the demo table",
        parameters: {
            type: "object",
            properties: { limit: { type: "number", description: "How many rows" } },
        },
        execute: async (_id: string, params: DemoParams) => {
            if (!Number.isFinite(params.limit)) throw new Error("limit must be a number");
            const rows = [{ id: 1 }, { id: 2 }, { id: 3 }];
            return {
                content: [{ type: "text", text: JSON.stringify(rows.slice(0, params.limit)) }],
            };
        },
    });
}
