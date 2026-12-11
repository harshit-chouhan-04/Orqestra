import type {
  CreditOrderCheckout, CreditOrderView, CreditPacksResponse, CreditSubscriptionCheckout, CreditSubscriptionView,
} from "@paperclipai/shared";
import { api } from "./client";

/** Buying credits (doc/plans/2026-12-10-orqestra-saas-step4-payments.md). */
export const billingApi = {
  packs: (companyId: string) => api.get<CreditPacksResponse>(`/companies/${companyId}/credits/packs`),
  createOrder: (companyId: string, packId: string) => api.post<CreditOrderCheckout>(`/companies/${companyId}/credits/orders`, { packId }),
  order: (companyId: string, orderId: string) => api.get<CreditOrderView>(`/companies/${companyId}/credits/orders/${orderId}`),
  startPlan: (companyId: string, planId: string) =>
    api.post<CreditSubscriptionCheckout>(`/companies/${companyId}/credits/subscriptions`, { planId }),
  plan: (companyId: string, subscriptionId: string) =>
    api.get<CreditSubscriptionView>(`/companies/${companyId}/credits/subscriptions/${subscriptionId}`),
  cancelPlan: (companyId: string, subscriptionId: string) =>
    api.post<CreditSubscriptionView>(`/companies/${companyId}/credits/subscriptions/${subscriptionId}/cancel`, {}),
};
