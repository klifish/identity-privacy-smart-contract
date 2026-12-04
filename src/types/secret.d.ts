/**
 * Types for identity-privacy-sdk/secret: the member secret and the values derived from it
 */

/** A new member secret: 32 random bytes, 0x followed by 64 hex digits */
export declare function generateSecret(): string;

/** Check a member secret (0x followed by 64 hex digits); returns it in lower case */
export declare function parseSecret(secret: string): string;

/** The inputs of the member's registry leaf, Pedersen(secret ‖ nullifier) */
export declare function deriveRegistrySecrets(secret: string): { secret: bigint; nullifier: bigint };

/**
 * The value behind commitment number `countId` of the member's account number `accountIndex`:
 * countId 0 when the account is created; the current commitment is number countId() - 1
 */
export declare function deriveAccountSecret(
  secret: string,
  options?: { accountIndex?: number | bigint; countId?: number | bigint }
): bigint;

/** The value behind the commitment of the member's UserData number `index` */
export declare function deriveUserDataSecret(secret: string, options?: { index?: number | bigint }): bigint;
