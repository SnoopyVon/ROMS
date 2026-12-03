import { handleRequest } from "./index.ts";

interface StoredChallenge {
  action_sequence: string[];
  ip_hash: string;
  expires_at: string;
  consumed: boolean;
}

function assertEquals<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(
      `${message}; expected ${String(expected)}, received ${String(actual)}`,
    );
  }
}

Deno.test({
  name: "face login issues, consumes, expires, and rejects reused challenges",
  permissions: { net: true, env: true },
  async fn() {
    const previousUrl = Deno.env.get("SUPABASE_URL");
    const previousServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const previousRedirect = Deno.env.get("INVITE_REDIRECT_URL");
    const challengeIds = [
      "8a7fbe8e-ec7e-41f2-9fb5-b7d77fca347c",
      "9a7fbe8e-ec7e-41f2-9fb5-b7d77fca347c",
      "7a7fbe8e-ec7e-41f2-9fb5-b7d77fca347c",
    ];
    const challenges = new Map<string, StoredChallenge>();
    let challengeIndex = 0;
    let issueExpiredChallenge = false;
    let generatedLinks = 0;
    const descriptor = Array(128).fill(0.01);
    const makeEvidence = (actions: string[]) => ({
      baseline: { yaw: 0, face_ratio: 0.2 },
      steps: actions.map((action) => ({
        action,
        yaw: action === "left" ? 0.14 : -0.14,
      })),
    });
    const mockServer = Deno.serve(
      {
        hostname: "127.0.0.1",
        port: 0,
        onListen: () => {},
      },
      async (request) => {
        const url = new URL(request.url);
        if (
          url.pathname === "/rest/v1/rpc/costtrack_check_face_login_rate_limit"
        ) {
          return Response.json(true);
        }
        if (
          url.pathname === "/rest/v1/rpc/costtrack_create_face_login_challenge"
        ) {
          const body = await request.json() as {
            p_action_sequence: string[];
            p_ip_hash: string;
          };
          const challengeId = challengeIds[challengeIndex++];
          const createdAt = new Date();
          const expiresAt = issueExpiredChallenge
            ? new Date(createdAt.getTime() - 1000)
            : new Date(createdAt.getTime() + 120_000);
          issueExpiredChallenge = false;
          const stored = {
            action_sequence: body.p_action_sequence,
            ip_hash: body.p_ip_hash,
            expires_at: expiresAt.toISOString(),
            consumed: false,
          };
          challenges.set(challengeId, stored);
          return Response.json([{
            challenge_id: challengeId,
            action_sequence: stored.action_sequence,
            created_at: createdAt.toISOString(),
            expires_at: stored.expires_at,
          }]);
        }
        if (
          url.pathname === "/rest/v1/rpc/costtrack_consume_face_login_challenge"
        ) {
          const body = await request.json() as {
            p_challenge_id: string;
            p_ip_hash: string;
          };
          const stored = challenges.get(body.p_challenge_id);
          if (
            !stored ||
            stored.consumed ||
            stored.ip_hash !== body.p_ip_hash ||
            Date.parse(stored.expires_at) <= Date.now()
          ) {
            return Response.json([]);
          }
          stored.consumed = true;
          return Response.json([{
            action_sequence: stored.action_sequence,
            created_at: new Date().toISOString(),
            expires_at: stored.expires_at,
          }]);
        }
        if (url.pathname === "/rest/v1/profiles") {
          return Response.json([{
            id: "staff-1",
            email: "staff@example.test",
          }]);
        }
        if (url.pathname === "/rest/v1/user_face_templates") {
          return Response.json([{ user_id: "staff-1", descriptor }]);
        }
        if (url.pathname === "/auth/v1/admin/generate_link") {
          generatedLinks += 1;
          return Response.json({
            hashed_token: "a".repeat(64),
          });
        }
        return Response.json(
          { message: `Unexpected mock request: ${url.pathname}` },
          { status: 404 },
        );
      },
    );

    try {
      Deno.env.set("SUPABASE_URL", `http://127.0.0.1:${mockServer.addr.port}`);
      Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "face-login-test-service-key");
      Deno.env.set("INVITE_REDIRECT_URL", "https://roms.example.test/");

      const post = (body: unknown) =>
        handleRequest(
          new Request("https://face-login.example.test", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "cf-connecting-ip": "203.0.113.42",
            },
            body: JSON.stringify(body),
          }),
        );
      const issuedResponse = await post({ action: "challenge" });
      assertEquals(issuedResponse.status, 200, "a challenge should be issued");
      const issued = await issuedResponse.json();
      const expectedActions = issued.actions as string[];
      assertEquals(
        issued.actions.join(","),
        challenges.get(issued.challenge_id)?.action_sequence.join(","),
        "the response should contain the stored challenge actions",
      );
      const challengeId = issued.challenge_id as string;
      const validResponse = makeEvidence(expectedActions);

      const success = await post({
        action: "verify",
        challenge_id: challengeId,
        descriptor,
        challenge_response: validResponse,
      });
      assertEquals(
        success.status,
        200,
        "valid evidence and a matching face should sign in",
      );
      const successBody = await success.json();
      assertEquals(
        successBody.token_hash,
        "a".repeat(64),
        "the existing magic-link flow should remain intact",
      );
      assertEquals(
        generatedLinks,
        1,
        "only a valid challenge should generate a login link",
      );

      const replay = await post({
        action: "verify",
        challenge_id: challengeId,
        descriptor,
        challenge_response: validResponse,
      });
      assertEquals(
        replay.status,
        401,
        "a consumed challenge should be rejected",
      );
      assertEquals(
        (await replay.json()).code,
        "challenge_invalid",
        "replays should have a stable error code",
      );

      issueExpiredChallenge = true;
      const expiredIssue = await post({ action: "challenge" });
      const expiredChallengeId = (await expiredIssue.json()).challenge_id;
      const expired = await post({
        action: "verify",
        challenge_id: expiredChallengeId,
        descriptor,
        challenge_response: makeEvidence(["left", "right"]),
      });
      assertEquals(
        expired.status,
        401,
        "an expired challenge should be rejected",
      );

      const invalidIssue = await post({ action: "challenge" });
      const invalidChallenge = await invalidIssue.json();
      const invalidChallengeId = invalidChallenge.challenge_id as string;
      const invalidExpectedActions = invalidChallenge.actions as string[];
      const invalidEvidence = makeEvidence(invalidExpectedActions);
      const alternateAction = ["left", "right"]
        .find((action) => action !== invalidExpectedActions[0]);
      if (!alternateAction) {
        throw new Error("an alternate challenge action should exist");
      }
      invalidEvidence.steps[0] = makeEvidence([alternateAction]).steps[0];
      const invalid = await post({
        action: "verify",
        challenge_id: invalidChallengeId,
        descriptor,
        challenge_response: invalidEvidence,
      });
      assertEquals(
        invalid.status,
        401,
        "an incorrect action response should be rejected",
      );
      assertEquals(
        (await invalid.json()).code,
        "challenge_invalid",
        "invalid evidence should fail closed",
      );
      assertEquals(
        generatedLinks,
        1,
        "invalid and expired challenges must not create login links",
      );

      const unknown = await post({
        action: "verify",
        challenge_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        descriptor,
        challenge_response: makeEvidence(["left", "right"]),
      });
      assertEquals(
        unknown.status,
        401,
        "an unknown challenge should be rejected",
      );
    } finally {
      await mockServer.shutdown();
      if (previousUrl === undefined) Deno.env.delete("SUPABASE_URL");
      else Deno.env.set("SUPABASE_URL", previousUrl);
      if (previousServiceKey === undefined) {
        Deno.env.delete("SUPABASE_SERVICE_ROLE_KEY");
      } else {
        Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", previousServiceKey);
      }
      if (previousRedirect === undefined) {
        Deno.env.delete("INVITE_REDIRECT_URL");
      } else Deno.env.set("INVITE_REDIRECT_URL", previousRedirect);
    }
  },
});
