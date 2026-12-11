import {afterEach, beforeEach, describe, expect, test} from "vitest";
import {Redacted} from "effect";

import {
  browserLoginKinds,
  privateTeamBrowserAccess,
} from "../../src/core/browser-access.js";
import {createOidcIdentityProvider} from
  "../../src/identity/oidc-identity-provider.js";
import {publishNew} from "../support/publishing.js";
import {
  createTestInstallation,
  fetchVersion,
  removeTestInstallation,
  reserveLoopbackPort,
  startTestServer,
  type RunningTestServer,
  type TestInstallation,
} from "../support/runtime-harness.js";
import {
  startStubOidcLogin,
  startStubOidcProvider,
  type RunningStubOidcProvider,
} from "../support/stub-oidc-provider.js";

const clientSecret = "stub-oidc-client-secret-with-entropy";
// What a browser sends for a top-level navigation. Node's fetch rewrites
// Sec-Fetch-Mode, so every request goes through the harness's raw client.
const navigation = {
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Sec-Fetch-Dest": "document",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Site": "none",
};

describe("opening a private content link with the application login", () => {
  let installation: TestInstallation;
  let provider: RunningStubOidcProvider;
  let server: RunningTestServer | null = null;
  let applicationOrigin = "";

  // The stub provider signs in as the harness's bootstrap administrator by
  // default, so the session below belongs to an admitted member.
  beforeEach(async () => {
    installation = await createTestInstallation();
    provider = await startStubOidcProvider({
      clientId: "artifact-server-oidc-test",
      clientSecret,
    });
  });

  afterEach(async () => {
    if (server !== null) await server.stop();
    server = null;
    await provider.stop();
    await removeTestInstallation(installation);
  });

  async function startOidcServer(): Promise<RunningTestServer> {
    const port = await reserveLoopbackPort();
    applicationOrigin = `http://127.0.0.1:${port}`;
    return startTestServer(installation, {
      applicationOrigin,
      browserAccess: privateTeamBrowserAccess(browserLoginKinds.oidc),
      interactiveIdentityProvider: createOidcIdentityProvider({
        applicationOrigin,
        clientId: provider.clientId,
        clientSecret: Redacted.make(clientSecret, {label: "oidc-client-secret"}),
        issuer: provider.issuer,
        scopes: "openid email profile",
      }),
      port,
    });
  }

  async function signIn(running: RunningTestServer): Promise<string> {
    const authorization = await startStubOidcLogin(running.baseUrl);
    const signedIn = await fetchVersion(
      running,
      authorization.callbackUrl.toString(),
      "GET",
      {...navigation, Cookie: authorization.handshakeCookie},
    );
    expect(signedIn.status).toBe(303);
    return signedIn.headers.getSetCookie()
      .filter((value) =>
        value.startsWith("artifact_session=") || value.startsWith("artifact_csrf=")
      )
      .map((value) => value.split(";", 1)[0] ?? "")
      .join("; ");
  }

  async function publishPrivate(running: RunningTestServer): Promise<URL> {
    const published = await publishNew(running, installation, {
      accessSetting: "account_required",
      content: "<!doctype html><title>Private page</title>",
      idempotencyKey: "content-login-redirect-publication",
      mediaType: "text/html; charset=utf-8",
      path: "docs/index.html",
    });
    return new URL(published.body.links.version);
  }

  test("a signed-in member's navigation to a bare content link ends on the page", async () => {
    const running = server = await startOidcServer();
    const versionUrl = await publishPrivate(running);
    const contentToken = versionUrl.hostname.split(".", 1)[0] ?? "";
    const pageUrl = new URL("/docs/index.html", versionUrl).toString();

    // 1. The content host sends the navigation to the application route.
    const first = await fetchVersion(running, pageUrl, "GET", navigation);
    expect(first.status).toBe(302);
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    expect(first.headers.get("location")).toBe(
      `${applicationOrigin}/auth/content/${contentToken}?path=docs%2Findex.html`,
    );
    const attempt = first.headers.getSetCookie()
      .find((value) => value.startsWith("artifact_content_login="));
    expect(attempt).toContain("Max-Age=60");
    expect(attempt).toContain("HttpOnly");
    const attemptCookie = attempt?.split(";", 1)[0] ?? "";

    // 2. Without an application session the route sends the browser to sign in
    // and comes back to itself.
    const loginRoute = first.headers.get("location") ?? "";
    const unsigned = await fetchVersion(running, loginRoute, "GET", navigation);
    expect(unsigned.status).toBe(302);
    const loginUrl = new URL(unsigned.headers.get("location") ?? "", applicationOrigin);
    expect(loginUrl.pathname).toBe("/auth/login");
    expect(loginUrl.searchParams.get("returnTo")).toBe(
      `/auth/content/${contentToken}?path=docs%2Findex.html`,
    );

    // 3. Signed in, the route issues a bootstrap for exactly this version and
    // path on the configured content domain.
    const session = await signIn(running);
    const issued = await fetchVersion(running, loginRoute, "GET", {
      ...navigation,
      Cookie: session,
    });
    expect(issued.status).toBe(303);
    expect(issued.headers.get("cache-control")).toBe("private, no-store");
    expect(issued.headers.get("referrer-policy")).toBe("no-referrer");
    const bootstrapUrl = new URL(issued.headers.get("location") ?? "");
    expect(bootstrapUrl.origin).toBe(versionUrl.origin);
    expect(bootstrapUrl.pathname).toBe("/docs/index.html");
    expect(bootstrapUrl.searchParams.has("__artifact_bootstrap")).toBe(true);

    // 4. The content host exchanges it, sets the session and clears the attempt.
    const exchanged = await fetchVersion(running, bootstrapUrl.toString(), "GET", {
      ...navigation,
      Cookie: attemptCookie,
    });
    expect(exchanged.status).toBe(200);
    const setCookies = exchanged.headers.getSetCookie();
    expect(setCookies.some((value) => value.startsWith("artifact_content="))).toBe(true);
    expect(setCookies).toContainEqual(expect.stringMatching(
      /^artifact_content_login=1; Path=\/; Max-Age=0;/u,
    ));
    const contentCookie = setCookies
      .find((value) => value.startsWith("artifact_content="))
      ?.split(";", 1)[0] ?? "";

    // The bootstrap is single-use.
    const replay = await fetchVersion(running, bootstrapUrl.toString(), "GET", navigation);
    expect(replay.status).toBe(401);

    const root = await fetchVersion(running, versionUrl.toString(), "GET", {
      ...navigation,
      Cookie: contentCookie,
    });
    expect(root.status).toBe(200);
    expect(await root.text()).toContain("Private page");
  });

  test("only top-level navigations are redirected, and only once per attempt", async () => {
    const running = server = await startOidcServer();
    const versionUrl = (await publishPrivate(running)).toString();

    const nonNavigations: readonly Record<string, string>[] = [
      {Accept: "*/*"},
      {Accept: "*/*", "Sec-Fetch-Dest": "empty", "Sec-Fetch-Mode": "cors"},
      {...navigation, "Sec-Fetch-Dest": "iframe"},
      {...navigation, "Sec-Fetch-Dest": "script", "Sec-Fetch-Mode": "no-cors"},
      {...navigation, Cookie: "artifact_content_login=1"},
    ];
    const responses = await Promise.all(nonNavigations.map((headers) =>
      fetchVersion(running, versionUrl, "GET", headers)
    ));
    expect(responses.map((response) => response.status))
      .toEqual(nonNavigations.map(() => 401));
    expect(responses.map((response) => response.headers.get("location")))
      .toEqual(nonNavigations.map(() => null));
    const head = await fetchVersion(running, versionUrl, "HEAD", navigation);
    expect(head.status).toBe(401);
  });

  test("the application route refuses what it cannot open", async () => {
    const running = server = await startOidcServer();
    const versionUrl = await publishPrivate(running);
    const contentToken = versionUrl.hostname.split(".", 1)[0] ?? "";
    const session = await signIn(running);
    const signedIn = {...navigation, Cookie: session};

    const unknown = await fetchVersion(
      running,
      `${applicationOrigin}/auth/content/${"0".repeat(32)}`,
      "GET",
      signedIn,
    );
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("location")).toBeNull();

    const refused = await Promise.all(
      ["review-abcdef0123456789abcdef", "not a token"].map((token) =>
        fetchVersion(
          running,
          `${applicationOrigin}/auth/content/${encodeURIComponent(token)}`,
          "GET",
          signedIn,
        )
      ),
    );
    expect(refused.map((response) => response.status)).toEqual([404, 404]);

    // A fetch, not a navigation, gets no bootstrap even with a session.
    const fetched = await fetchVersion(
      running,
      `${applicationOrigin}/auth/content/${contentToken}`,
      "GET",
      {Accept: "*/*", Cookie: session, "Sec-Fetch-Mode": "cors"},
    );
    expect(fetched.status).toBe(404);
    expect(fetched.headers.get("location")).toBeNull();

    const invalid = await Promise.all(
      ["../index.html", "/index.html", "a//b"].map((path) =>
        fetchVersion(
          running,
          `${applicationOrigin}/auth/content/${contentToken}?path=${encodeURIComponent(path)}`,
          "GET",
          signedIn,
        )
      ),
    );
    for (const response of invalid) {
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(response.status).toBeLessThan(500);
      expect(response.headers.get("location")).toBeNull();
    }
  });

  test("a local-owner install keeps the plain 401 and has no route", async () => {
    const running = server = await startTestServer(installation);
    const versionUrl = await publishPrivate(running);
    const contentToken = versionUrl.hostname.split(".", 1)[0] ?? "";

    const page = await fetchVersion(running, versionUrl.toString(), "GET", navigation);
    expect(page.status).toBe(401);
    const route = await fetchVersion(
      running,
      `${running.baseUrl}/auth/content/${contentToken}`,
      "GET",
      navigation,
    );
    expect(route.status).toBe(404);
  });
});
