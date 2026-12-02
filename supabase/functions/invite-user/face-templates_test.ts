import {
  DUPLICATE_FACE_MESSAGE,
  hasDuplicateFaceDescriptor,
} from "./face-templates.ts";

Deno.test("duplicate face registration returns the requested message", () => {
  if (
    DUPLICATE_FACE_MESSAGE !==
      "This face is already registered and cannot be registered again."
  ) {
    throw new Error(
      "duplicate face registration must use the requested message",
    );
  }
});

Deno.test("duplicate face checks use the existing face-login match threshold", () => {
  const candidate = Array(128).fill(0);
  const matching = Array(128).fill(0);
  matching[0] = 0.3;
  const partial = Array(128).fill(0);
  partial[0] = 0.32;

  if (!hasDuplicateFaceDescriptor(candidate, [matching])) {
    throw new Error(
      "a registered face at the login match threshold must be rejected",
    );
  }
  if (hasDuplicateFaceDescriptor(candidate, [partial])) {
    throw new Error(
      "a partial face match must not block a different registration",
    );
  }
});

Deno.test("duplicate face checks reject invalid stored descriptors instead of skipping them", () => {
  let rejected = false;
  try {
    hasDuplicateFaceDescriptor(Array(128).fill(0), [Array(127).fill(0)]);
  } catch {
    rejected = true;
  }
  if (!rejected) throw new Error("invalid stored face data must fail closed");
});
