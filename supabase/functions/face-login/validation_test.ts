import {
  classifyFaceSimilarity,
  createFaceLoginChallengeActions,
  FACE_LOGIN_CHALLENGE_ACTIONS,
  faceDescriptorDistance,
  FaceLoginValidationError,
  faceSimilarityScore,
  isFaceLoginChallengeExpired,
  parseFaceLoginPayload,
  parseFaceLoginRequest,
  validateFaceLoginChallengeResponse,
} from "./validation.ts";

function assertEquals<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(
      `${message}; expected ${String(expected)}, received ${String(actual)}`,
    );
  }
}

function assertValidationError(action: () => unknown, message: string): void {
  try {
    action();
  } catch (error) {
    if (error instanceof FaceLoginValidationError) return;
    throw error;
  }
  throw new Error(message);
}

Deno.test("accepts a finite 128-value face descriptor", () => {
  const descriptor = Array(128).fill(0.01);
  const parsed = parseFaceLoginPayload({ descriptor });
  assertEquals(
    parsed.descriptor.length,
    128,
    "the descriptor length should be preserved",
  );
  assertEquals(
    faceDescriptorDistance(descriptor, descriptor),
    0,
    "matching descriptors should have zero distance",
  );
});

Deno.test("classifies login face scores using the requested thresholds", () => {
  assertEquals(faceSimilarityScore(0.3), 85, "85 percent should pass");
  assertEquals(
    classifyFaceSimilarity(0.3),
    "match",
    "scores of 85 and higher should match",
  );
  assertEquals(
    faceSimilarityScore(0.32),
    84,
    "84 percent should remain partial",
  );
  assertEquals(
    classifyFaceSimilarity(0.32),
    "partial_match",
    "scores from 70 through 84 should ask for a retry",
  );
  assertEquals(
    faceSimilarityScore(0.6),
    70,
    "70 percent should remain partial",
  );
  assertEquals(
    classifyFaceSimilarity(0.6),
    "partial_match",
    "70 percent should not sign in",
  );
  assertEquals(faceSimilarityScore(0.62), 69, "scores below 70 should fail");
  assertEquals(
    classifyFaceSimilarity(0.62),
    "no_match",
    "scores below 70 should be rejected",
  );
});

Deno.test("rejects malformed or out-of-range face descriptors", () => {
  for (
    const payload of [
      null,
      {},
      { descriptor: Array(127).fill(0) },
      { descriptor: [...Array(127).fill(0), Infinity] },
      { descriptor: [...Array(127).fill(0), 1.1] },
      { descriptor: Array(128).fill(0), liveness_passed: true },
    ]
  ) {
    assertValidationError(
      () => parseFaceLoginPayload(payload),
      "invalid descriptors and unsupported fields should be rejected",
    );
  }
});

Deno.test("rejects malformed stored face descriptors", () => {
  const descriptor = Array(128).fill(0);
  try {
    faceDescriptorDistance(descriptor, Array(127).fill(0));
  } catch (error) {
    if (
      error instanceof Error &&
      /stored face descriptor is invalid/.test(error.message)
    ) return;
    throw error;
  }
  throw new Error("malformed stored descriptors should be rejected");
});

Deno.test("creates two distinct head-turn actions in randomized order", () => {
  const first = createFaceLoginChallengeActions((maxExclusive) =>
    maxExclusive - 1
  );
  const second = createFaceLoginChallengeActions(() => 0);

  assertEquals(first.length, 2, "a challenge should contain two actions");
  assertEquals(new Set(first).size, 2, "challenge actions should be unique");
  assertEquals(new Set(second).size, 2, "challenge actions should be unique");
  assertEquals(
    first.join(","),
    "left,right",
    "the injected order should be deterministic",
  );
  assertEquals(
    second.join(","),
    "right,left",
    "a different random stream should alter the order",
  );
  if (!first.every((action) => FACE_LOGIN_CHALLENGE_ACTIONS.includes(action))) {
    throw new Error("challenge actions should come from the allowed set");
  }
});

Deno.test("accepts valid server-issued challenge requests and evidence", () => {
  const descriptor = Array(128).fill(0.01);
  const request = parseFaceLoginRequest({
    action: "verify",
    challenge_id: "8a7fbe8e-ec7e-41f2-9fb5-b7d77fca347c",
    descriptor,
    challenge_response: {
      baseline: { yaw: 0, face_ratio: 0.2 },
      steps: [
        { action: "left", yaw: 0.14 },
        { action: "right", yaw: -0.14 },
      ],
    },
  });
  if (request.action !== "verify") {
    throw new Error(
      "verify requests should be parsed as verification requests",
    );
  }

  validateFaceLoginChallengeResponse(
    ["left", "right"],
    request.challenge_response,
  );
});

Deno.test("rejects mismatched, forged-shape, and incomplete challenge responses", () => {
  const descriptor = Array(128).fill(0.01);
  const request = parseFaceLoginRequest({
    action: "verify",
    challenge_id: "8a7fbe8e-ec7e-41f2-9fb5-b7d77fca347c",
    descriptor,
    challenge_response: {
      baseline: { yaw: 0, face_ratio: 0.2 },
      steps: [
        { action: "right", yaw: 0.14 },
        { action: "left", yaw: -0.14 },
      ],
    },
  });
  if (request.action !== "verify") {
    throw new Error(
      "verify requests should be parsed as verification requests",
    );
  }

  assertValidationError(
    () =>
      validateFaceLoginChallengeResponse(
        ["left", "right"],
        request.challenge_response,
      ),
    "incorrect action order and failed measurements should be rejected",
  );
  assertValidationError(
    () => parseFaceLoginRequest({ descriptor }),
    "descriptor-only requests must not bypass the challenge",
  );
  assertValidationError(
    () =>
      parseFaceLoginRequest({
        action: "verify",
        challenge_id: "not-a-uuid",
        descriptor,
        challenge_response: {},
      }),
    "invalid challenge IDs should be rejected",
  );
});

Deno.test("treats expired and malformed challenge timestamps as expired", () => {
  const now = Date.parse("2026-12-01T12:00:00Z");
  assertEquals(
    isFaceLoginChallengeExpired("2026-12-01T11:59:59Z", now),
    true,
    "past challenges should expire",
  );
  assertEquals(
    isFaceLoginChallengeExpired("2026-12-01T12:00:01Z", now),
    false,
    "future challenges should remain valid",
  );
  assertEquals(
    isFaceLoginChallengeExpired("not-a-timestamp", now),
    true,
    "invalid expiry values should fail closed",
  );
});
