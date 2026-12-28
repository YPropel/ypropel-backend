// Helpers that keep payments working after YPropel moved to a new Stripe account.
//
// users.stripe_customer_id and the subscription id columns can still hold ids that
// were created in the previous Stripe account. The current key can't see those,
// and Stripe answers "resource_missing" for them.
import { query } from "../../db";

export function isMissingInStripe(err: any): boolean {
  return err?.code === "resource_missing";
}

// Returns a customer id that exists in the current Stripe account.
// An id from the previous account is replaced; any other Stripe error is thrown,
// so a network problem or a wrong key never overwrites a good id.
export async function getOrCreateStripeCustomer(
  stripe: any,
  user: { id: number; email?: string | null; stripe_customer_id?: string | null }
): Promise<string> {
  if (user.stripe_customer_id) {
    try {
      const existing = await stripe.customers.retrieve(user.stripe_customer_id);
      if (!existing.deleted) return existing.id;
    } catch (err) {
      if (!isMissingInStripe(err)) throw err;
    }
  }

  const customer = await stripe.customers.create({
    email: user.email || undefined,
    metadata: { userId: String(user.id) },
  });
  await query("UPDATE users SET stripe_customer_id = $1 WHERE id = $2", [customer.id, user.id]);
  return customer.id;
}

// Finds the member a subscription event belongs to: by customer id first, then by
// the userId our checkouts put on the subscription.
export async function findUserIdForSubscription(subscription: any): Promise<number | null> {
  const byCustomer = await query("SELECT id FROM users WHERE stripe_customer_id = $1", [
    String(subscription.customer),
  ]);
  if (byCustomer.rows.length > 0) return byCustomer.rows[0].id;

  const metaUserId = Number(subscription.metadata?.userId);
  if (!Number.isInteger(metaUserId) || metaUserId <= 0) return null;
  const byId = await query("SELECT id FROM users WHERE id = $1", [metaUserId]);
  return byId.rows[0]?.id ?? null;
}

export const OLD_SUBSCRIPTION_MESSAGE =
  "Your plan has ended on YPropel. It was set up through our previous payment system, " +
  "so if you see any further charge for it, please contact us and we will help.";

// Used when a member cancels a subscription the current Stripe account doesn't have.
// No Stripe event will ever arrive for it, so access ends here. Only the member's own
// matching subscription is touched. Returns false when nothing matched.
export async function endOldAccountSubscription(
  userId: number,
  subscriptionId: string
): Promise<boolean> {
  const company = await query(
    `UPDATE users
     SET company_subscription_id = NULL,
         company_subscription_status = 'canceled',
         is_company_premium = FALSE
     WHERE id = $1 AND company_subscription_id = $2`,
    [userId, subscriptionId]
  );
  const student = await query(
    `UPDATE users
     SET subscription_id = NULL,
         subscription_status = 'canceled',
         is_premium = FALSE
     WHERE id = $1 AND subscription_id = $2`,
    [userId, subscriptionId]
  );
  const ended = (company.rowCount || 0) + (student.rowCount || 0) > 0;
  if (ended) {
    console.warn(
      `User ${userId} cancelled subscription ${subscriptionId} from the previous Stripe account. ` +
        "It was ended on YPropel only; Stripe could not be told."
    );
  }
  return ended;
}
