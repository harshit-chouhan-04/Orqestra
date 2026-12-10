import type { InstanceBillingStatus, InstanceCreditOrderRow, InstanceCreditSubscriptionRow } from "@paperclipai/shared";
import { api } from "./client";

/** Instance admins: payment provider status and credit orders (doc/plans/2026-12-10-orqestra-saas-step4-payments.md). */
export const billingApi = {
  status: () => api.get<InstanceBillingStatus>("/instance/billing"),
  orders: () => api.get<{ orders: InstanceCreditOrderRow[] }>("/instance/credit-orders"),
  subscriptions: () => api.get<{ subscriptions: InstanceCreditSubscriptionRow[] }>("/instance/credit-subscriptions"),
};
