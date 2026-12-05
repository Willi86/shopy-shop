export class CheckoutAttemptRetiredError extends Error {
  constructor() {
    super("Checkout attempt has been retired");

    this.name = "CheckoutAttemptRetiredError";

    this.code = "CHECKOUT_ATTEMPT_RETIRED";
  }
}

export function isCheckoutAttemptRetirementRejection(databaseError) {
  return (
    databaseError !== null &&
    typeof databaseError === "object" &&
    databaseError.code === "23514" &&
    databaseError.message === "Checkout attempt has been retired"
  );
}
