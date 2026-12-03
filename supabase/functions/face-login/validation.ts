export class FaceLoginValidationError extends Error {}

export interface FaceLoginPayload {
  descriptor: number[];
}

export const FACE_LOGIN_CHALLENGE_ACTIONS = [
  "left",
  "right",
] as const;
export const FACE_LOGIN_CHALLENGE_STEP_COUNT = 2;

export type FaceLoginChallengeAction =
  typeof FACE_LOGIN_CHALLENGE_ACTIONS[number];

export interface FaceLoginChallengeBaseline {
  yaw: number;
  face_ratio: number;
}

export type FaceLoginChallengeStep = { action: "left" | "right"; yaw: number };

export interface FaceLoginChallengeResponse {
  baseline: FaceLoginChallengeBaseline;
  steps: FaceLoginChallengeStep[];
}

export type FaceLoginRequest =
  | { action: "challenge" }
  | {
    action: "verify";
    challenge_id: string;
    descriptor: number[];
    challenge_response: FaceLoginChallengeResponse;
  };

export type FaceLoginMatchStatus = "match" | "partial_match" | "no_match";

function secureRandomIndex(maxExclusive: number): number {
  const range = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
  const value = new Uint32Array(1);
  do {
    crypto.getRandomValues(value);
  } while (value[0] >= range);
  return value[0] % maxExclusive;
}

export function createFaceLoginChallengeActions(
  randomIndex: (maxExclusive: number) => number = secureRandomIndex,
): FaceLoginChallengeAction[] {
  const actions = [...FACE_LOGIN_CHALLENGE_ACTIONS];
  for (let index = actions.length - 1; index > 0; index -= 1) {
    const swapIndex = randomIndex(index + 1);
    if (!Number.isInteger(swapIndex) || swapIndex < 0 || swapIndex > index) {
      throw new FaceLoginValidationError(
        "The face challenge randomizer is invalid.",
      );
    }
    [actions[index], actions[swapIndex]] = [actions[swapIndex], actions[index]];
  }
  return actions.slice(0, FACE_LOGIN_CHALLENGE_STEP_COUNT);
}

export function faceSimilarityScore(distance: number): number {
  if (!Number.isFinite(distance) || distance < 0) {
    throw new FaceLoginValidationError("The face distance is invalid.");
  }
  return Math.max(0, Math.min(100, Math.round((1 - distance / 2) * 100)));
}

export function classifyFaceSimilarity(distance: number): FaceLoginMatchStatus {
  const score = faceSimilarityScore(distance);
  if (score >= 85) return "match";
  if (score >= 70) return "partial_match";
  return "no_match";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFaceLoginChallengeAction(
  value: unknown,
): value is FaceLoginChallengeAction {
  return typeof value === "string" &&
    (FACE_LOGIN_CHALLENGE_ACTIONS as readonly string[]).includes(value);
}

function isFiniteInRange(
  value: unknown,
  min: number,
  max: number,
): value is number {
  return typeof value === "number" && Number.isFinite(value) &&
    value >= min && value <= max;
}

function parseChallengeStep(value: unknown): FaceLoginChallengeStep {
  if (!isRecord(value) || !isFaceLoginChallengeAction(value.action)) {
    throw new FaceLoginValidationError(
      "The face challenge response is invalid.",
    );
  }

  if (
    Object.keys(value).length !== 2 ||
    !isFiniteInRange(value.yaw, -0.6, 0.6)
  ) {
    throw new FaceLoginValidationError(
      "The head-turn challenge evidence is invalid.",
    );
  }
  return { action: value.action, yaw: value.yaw };
}

function parseChallengeResponse(value: unknown): FaceLoginChallengeResponse {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 2 ||
    !isRecord(value.baseline) ||
    Object.keys(value.baseline).length !== 2 ||
    !isFiniteInRange(value.baseline.yaw, -0.6, 0.6) ||
    !isFiniteInRange(value.baseline.face_ratio, 0.09, 0.6) ||
    !Array.isArray(value.steps) ||
    value.steps.length !== FACE_LOGIN_CHALLENGE_STEP_COUNT
  ) {
    throw new FaceLoginValidationError(
      "The face challenge response is invalid.",
    );
  }

  return {
    baseline: {
      yaw: value.baseline.yaw,
      face_ratio: value.baseline.face_ratio,
    },
    steps: value.steps.map(parseChallengeStep),
  };
}

export function parseFaceLoginRequest(value: unknown): FaceLoginRequest {
  if (!isRecord(value) || typeof value.action !== "string") {
    throw new FaceLoginValidationError("A face login action is required.");
  }

  if (value.action === "challenge") {
    if (Object.keys(value).length !== 1) {
      throw new FaceLoginValidationError(
        "The face challenge request is invalid.",
      );
    }
    return { action: "challenge" };
  }

  if (
    value.action !== "verify" ||
    Object.keys(value).length !== 4 ||
    typeof value.challenge_id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      .test(value.challenge_id)
  ) {
    throw new FaceLoginValidationError("The face login challenge is invalid.");
  }

  const descriptor =
    parseFaceLoginPayload({ descriptor: value.descriptor }).descriptor;
  return {
    action: "verify",
    challenge_id: value.challenge_id,
    descriptor,
    challenge_response: parseChallengeResponse(value.challenge_response),
  };
}

export function validateFaceLoginChallengeResponse(
  expectedActions: unknown,
  response: FaceLoginChallengeResponse,
): void {
  if (
    !Array.isArray(expectedActions) ||
    expectedActions.length !== FACE_LOGIN_CHALLENGE_STEP_COUNT ||
    !expectedActions.every(isFaceLoginChallengeAction) ||
    new Set(expectedActions).size !== FACE_LOGIN_CHALLENGE_STEP_COUNT ||
    response.steps.length !== expectedActions.length
  ) {
    throw new FaceLoginValidationError("The face login challenge is invalid.");
  }

  const baselineYaw = response.baseline.yaw;
  for (let index = 0; index < expectedActions.length; index += 1) {
    const expected = expectedActions[index];
    const step = response.steps[index];
    if (step.action !== expected) {
      throw new FaceLoginValidationError(
        "The face challenge actions do not match.",
      );
    }

    if (
      (expected === "left" && step.yaw < baselineYaw + 0.12) ||
      (expected === "right" && step.yaw > baselineYaw - 0.12)
    ) {
      throw new FaceLoginValidationError(
        "The face challenge response was not completed.",
      );
    }
  }
}

export function isFaceLoginChallengeExpired(
  expiresAt: string,
  now = Date.now(),
): boolean {
  const expiration = Date.parse(expiresAt);
  return !Number.isFinite(expiration) || expiration <= now;
}

export function parseFaceLoginPayload(value: unknown): FaceLoginPayload {
  if (
    !isRecord(value) || Object.keys(value).some((key) => key !== "descriptor")
  ) {
    throw new FaceLoginValidationError("A face descriptor is required.");
  }
  const descriptor = value.descriptor;
  if (
    !Array.isArray(descriptor) ||
    descriptor.length !== 128 ||
    !descriptor.every((item) =>
      typeof item === "number" &&
      Number.isFinite(item) &&
      item >= -1 &&
      item <= 1
    )
  ) {
    throw new FaceLoginValidationError("The face descriptor is invalid.");
  }
  return { descriptor };
}

export function faceDescriptorDistance(
  first: number[],
  second: unknown,
): number {
  if (
    !Array.isArray(second) ||
    first.length !== 128 ||
    !first.every((item) =>
      Number.isFinite(item) &&
      item >= -1 &&
      item <= 1
    ) ||
    second.length !== 128 ||
    !second.every((item) =>
      typeof item === "number" &&
      Number.isFinite(item) &&
      item >= -1 &&
      item <= 1
    )
  ) {
    throw new Error("A stored face descriptor is invalid.");
  }
  let squaredDistance = 0;
  for (let index = 0; index < first.length; index += 1) {
    squaredDistance += (first[index] - second[index]) ** 2;
  }
  return Math.sqrt(squaredDistance);
}
