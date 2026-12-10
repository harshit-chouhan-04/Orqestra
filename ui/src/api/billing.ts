import type {
  CreditOrderView, CreditRefundRequest, InstanceBillingStatus, InstanceCreditOrderRow, InstanceCreditSubscriptionRow, InstancePaymentEventRow,
} from "@paperclipai/shared";
import { api } from "./client";

/** Instance admins: payment provider status and credit orders (doc/plans/2026-12-10-orqestra-saas-step4-payments.md). */
export const billingApi = {
  status: () => api.get<InstanceBillingStatus>("/instance/billing"),
  orders: () => api.get<{ orders: InstanceCreditOrderRow[] }>("/instance/credit-orders"),
  refund: (orderId: string, body: CreditRefundRequest) => api.post<CreditOrderView>(`/instance/credit-orders/${orderId}/refund`, body),
  flaggedEvents: () => api.get<{ events: InstancePaymentEventRow[] }>("/instance/payment-events/flagged"),
  subscriptions: () => api.get<{ subscriptions: InstanceCreditSubscriptionRow[] }>("/instance/credit-subscriptions"),
};
