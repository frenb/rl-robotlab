/**
 * Several tool providers (MCP clients, the workspace tools) as one. A name served twice goes to the first provider.
 * A provider that fails to list its tools is left out (and reported in `problems`) so the others keep working.
 */
export class Toolbox {
  constructor(providers) {
    this.providers = providers;
    this.owner = new Map();
    this.problems = {};
  }

  async listTools() {
    const lists = await Promise.allSettled(this.providers.map((p) => p.listTools()));
    const tools = [];
    this.owner = new Map();
    this.problems = {};
    lists.forEach((r, i) => {
      const provider = this.providers[i];
      if (r.status === 'rejected') {
        this.problems[provider.name] = r.reason?.message || String(r.reason);
        return;
      }
      for (const t of r.value) {
        if (this.owner.has(t.name)) continue;
        this.owner.set(t.name, provider);
        tools.push(t);
      }
    });
    return tools;
  }

  async callTool(name, args) {
    if (!this.owner.has(name)) await this.listTools();
    const provider = this.owner.get(name);
    if (!provider) return { text: `Unknown tool ${name}.`, images: [], parts: [], isError: true };
    return provider.callTool(name, args);
  }
}
