/** Templates: every one says its job, its steps, its rules, its output and where it writes. */
import { describe, expect, it, afterAll, beforeAll, beforeEach } from "vitest";
import { client, fakeProvider, testServer, textReply, type FakeProvider } from "./helpers.js";
import { TEAM, TEMPLATES, agentFromTemplate, templateById } from "../apps/web/src/lib/templates.js";

let server: Awaited<ReturnType<typeof testServer>>;
let provider: FakeProvider;

beforeAll(async () => {
  server = await testServer();
  provider = await fakeProvider();
});
afterAll(async () => {
  await provider.close();
  await server.close();
});
beforeEach(() => { provider.replies.length = 0; });

describe("agent templates", () => {
  it("covers the five roles, each with instructions that say what, how, what not and where", () => {
    expect(TEMPLATES.map((t) => t.name)).toEqual(["Programmer", "Reviewer", "Researcher", "Writer", "Web tester"]);
    for (const t of TEMPLATES) {
      expect(t.description.length).toBeGreaterThan(10);
      expect(t.instructions).toContain("Your job");
      expect(t.instructions).toContain("Rules");
      expect(t.instructions).toContain("Output format");
      expect(t.instructions.toLowerCase()).toContain("files");
      expect(t.tools.length).toBeGreaterThan(0);
    }
    // The reviewer reads but does not write code; the writer needs no terminal.
    expect(templateById("reviewer")?.instructions).toContain("Do not change files");
    expect(templateById("writer")?.tools).not.toContain("terminal");
  });

  it("builds an agent from a template, with the template's tools", () => {
    const agent = agentFromTemplate(templateById("programmer")!, "Builder");
    expect(agent.tools).toEqual(["files", "terminal", "code"]);
    expect(agent.instructions).toContain("You are a programmer");
    expect(agent.name).toBe("Builder");
  });

  it("the team template names a lead, a builder, a reviewer and a tester", () => {
    expect(TEAM.map((m) => m.name)).toEqual(["Team lead", "Builder", "Reviewer", "Web tester"]);
    expect(TEAM[0]!.instructions).toContain("ask_agent");
    for (const m of TEAM) expect(templateById(m.template)).toBeTruthy();
  });
});

describe("improve instructions", () => {
  it("turns a short description into instructions with the connected model", async () => {
    const api = client(server.base);
    await api.session();
    provider.replies.push(textReply("You are a release manager.\n\nHow it works: ..."));
    const { instructions } = await api.json<{ instructions: string }>("POST", "/api/agents/improve-instructions", {
      provider: { name: "Test", baseUrl: provider.url, apiKey: "sk-test" },
      model: "model-a", name: "Release manager", description: "Prepares releases", current: "",
    });
    expect(instructions).toContain("release manager");
    // The description reached the model, and the reply carried the four requested parts.
    const system = (provider.requests.at(-1)!.body.messages as { content: string }[])[0]!.content;
    expect(system).toContain("Rules");
    expect(JSON.stringify(provider.requests.at(-1)!.body.messages)).toContain("Prepares releases");
  });

  it("needs a session and a description", async () => {
    const anonymous = client(server.base);
    expect((await anonymous.request("POST", "/api/agents/improve-instructions", {})).status).toBe(401);
    const api = client(server.base);
    await api.session();
    expect((await api.request("POST", "/api/agents/improve-instructions", { provider: { name: "Test", baseUrl: provider.url, apiKey: "sk-test" }, model: "m", description: "" })).status).toBe(400);
  });
});
