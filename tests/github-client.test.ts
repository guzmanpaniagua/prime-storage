import { beforeEach, describe, expect, it } from "vitest";
import { GithubClient } from "../src/index.js";

type RecordedRequest = {
  url: string;
  method: string;
  body: string | null;
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createFetchRecorder(
  handler: (url: string, init: RequestInit) => Response
): { fetchImpl: typeof fetch; calls: Array<{ url: string; method: string; body?: string; accept?: string }> } {
  const calls: Array<{ url: string; method: string; body?: string; accept?: string }> = [];
  const fetchImpl = (async (
    input: RequestInfo | URL,
    init?: RequestInit
  ) => {
    const requestInit = init ?? {};
    calls.push({
      url: String(input),
      method: requestInit.method ?? "GET",
      body:
        typeof requestInit.body === "string" ? requestInit.body : undefined,
      accept: new Headers(requestInit.headers).get("Accept") ?? undefined,
    });
    return handler(String(input), requestInit);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function makeClient(fetchImpl: typeof fetch): GithubClient {
  return new GithubClient(
    {
      owner: "acme",
      repository: "prime-storage",
      branch: "main",
      token: "test-token",
    },
    fetchImpl
  );
}

describe("GithubClient.fileExists", () => {
  it("returns true for 200", async () => {
    const { fetchImpl } = createFetchRecorder(() =>
      new Response(null, { status: 200 })
    );
    const client = makeClient(fetchImpl);

    await expect(client.fileExists("artifacts/prime.json")).resolves.toBe(true);
  });

  it("returns false for 404", async () => {
    const { fetchImpl } = createFetchRecorder(() =>
      new Response(null, { status: 404 })
    );
    const client = makeClient(fetchImpl);

    await expect(client.fileExists("store/missing.json")).resolves.toBe(false);
  });
});

describe("GithubClient.readBinaryFile", () => {
  it("requests and returns raw bytes instead of a Contents API base64 envelope", async () => {
    const bytes = new Uint8Array([0, 1, 2, 255]);
    const { fetchImpl, calls } = createFetchRecorder(() => new Response(bytes, { status: 200 }));
    const client = makeClient(fetchImpl);

    await expect(client.readBinaryFile("artifacts/large.json")).resolves.toEqual(bytes);
    expect(calls[0]?.url).toContain("/contents/artifacts/large.json");
    expect(calls[0]?.method).toBe("GET");
    expect(calls[0]?.accept).toBe("application/vnd.github.raw+json");
  });
});

describe("GithubClient.verifyBranch and listDirectory", () => {
  it("verifies the configured branch", async () => {
    const { fetchImpl, calls } = createFetchRecorder((url) =>
      url.endsWith("/git/ref/heads/main")
        ? jsonResponse(200, { object: { sha: "main-sha" } })
        : new Response(null, { status: 404 })
    );
    const client = makeClient(fetchImpl);

    await expect(client.verifyBranch()).resolves.toBeUndefined();
    expect(calls[0]?.url).toContain("/git/ref/heads/main");
  });

  it("lists the real campaign directory shape and returns an empty list when missing", async () => {
    const { fetchImpl } = createFetchRecorder((url) => {
      if (url.includes("/contents/campaigns")) {
        return jsonResponse(200, [
          { name: "prime-search-67879907-a359-4f09-8796-a1c0f4b2c0a8", type: "dir" },
        ]);
      }
      return new Response(null, { status: 404 });
    });
    const client = makeClient(fetchImpl);

    await expect(client.listDirectory("campaigns")).resolves.toEqual([
      { name: "prime-search-67879907-a359-4f09-8796-a1c0f4b2c0a8", type: "dir" },
    ]);
    await expect(client.listDirectory("missing")).resolves.toEqual([]);
  });

  it("ignores malformed items in a GitHub directory response", async () => {
    const { fetchImpl } = createFetchRecorder((url) => url.includes("/contents/campaigns")
      ? jsonResponse(200, [
        { name: "prime-search-67879907-a359-4f09-8796-a1c0f4b2c0a8", type: "dir" },
        { name: "malformed" },
      ])
      : new Response(null, { status: 404 }));
    const client = makeClient(fetchImpl);

    await expect(client.listDirectory("campaigns")).resolves.toEqual([
      { name: "prime-search-67879907-a359-4f09-8796-a1c0f4b2c0a8", type: "dir" },
    ]);
  });
});

describe("GithubClient.commitFiles", () => {
  it("creates blobs, tree, commit and updates the branch reference", async () => {
    const { fetchImpl, calls } = createFetchRecorder((url, init) => {
      const method = init.method ?? "GET";
      if (url.endsWith("/git/ref/heads/main")) {
        return jsonResponse(200, { object: { sha: "parent-commit-sha" } });
      }
      if (url.includes("/git/commits/parent-commit-sha")) {
        return jsonResponse(200, { tree: { sha: "parent-tree-sha" } });
      }
      if (url.endsWith("/git/blobs") && method === "POST") {
        return jsonResponse(201, { sha: `blob-sha-${calls.length}` });
      }
      if (url.endsWith("/git/trees") && method === "POST") {
        return jsonResponse(201, { sha: "new-tree-sha" });
      }
      if (url.endsWith("/git/commits") && method === "POST") {
        return jsonResponse(201, { sha: "new-commit-sha" });
      }
      if (url.endsWith("/git/refs/heads/main") && method === "PATCH") {
        return jsonResponse(200, { object: { sha: "new-commit-sha" } });
      }
      return new Response(null, { status: 500 });
    });
    const client = makeClient(fetchImpl);

    await expect(
      client.commitFiles(
        [
          { path: "artifacts/prime.json", base64: "eyJhIjoxfQ==" },
          { path: "artifacts/index.json", base64: "e30=" },
        ],
        "Publish artifacts"
      )
    ).resolves.toBeUndefined();

    const requestedUrls = calls.map((call) => call.url);
    expect(requestedUrls.some((url) => url.includes("/git/blobs"))).toBe(true);
    expect(requestedUrls.some((url) => url.includes("/git/trees"))).toBe(true);
    expect(
      calls.some(
        (call) =>
          call.url.includes("/git/commits") && call.method === "POST"
      )
    ).toBe(true);
    expect(
      calls.some(
        (call) =>
          call.url.includes("/git/refs/heads/main") &&
          call.method === "PATCH"
      )
    ).toBe(true);

    const blobCalls = calls.filter((call) => call.url.includes("/git/blobs"));
    expect(blobCalls).toHaveLength(2);
    expect(blobCalls[0]?.body).toContain("eyJhIjoxfQ==");

    const treeCall = calls.find((call) => call.url.includes("/git/trees"));
    expect(treeCallBody(treeCall)).toContain("parent-tree-sha");

    const refUpdate = calls.find(
      (call) => call.url.includes("/git/refs/heads/") && call.method === "PATCH"
    );
    expect(refUpdate?.body).toContain("new-commit-sha");
  });
});

function treeCallBody(
  call: { body?: string } | undefined
): string {
  return typeof call?.body === "string" ? call.body : "";
}
