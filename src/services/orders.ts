import "server-only";

import { type OrderItem } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getYocoCheckout, isYocoPaidStatus } from "@/lib/yoco";
import { sendOrderConfirmation } from "@/lib/mail";
import { ticketCreateData } from "@/services/tickets";

export async function markOrderPaid(orderId: string, paymentReference?: string) {
  const result = await prisma.$transaction(async (tx) => {
    const existing = await tx.order.findUnique({
      where: { id: orderId },
      include: { items: true, tickets: true }
    });

    if (!existing) throw new Error("Order not found");
    if (existing.status !== "PENDING") return { order: existing, shouldSendConfirmation: false };
    // Claim the order in this transaction before issuing tickets or changing coupon use.
    const claimed = await tx.order.updateMany({ where: { id: existing.id, status: 'PENDING' }, data: { status: existing.balanceDueCents > 0 ? 'PARTIALLY_PAID' : 'PAID' } });
    if (claimed.count !== 1) return { order: existing, shouldSendConfirmation: false };

    const createdTickets = [];
    for (const item of existing.items.filter((entry) => entry.type === "TICKET")) {
      for (let index = 0; index < item.quantity; index++) {
        if (!item.eventId || !item.ticketTypeId) throw new Error("Ticket order item is incomplete");
        createdTickets.push(await ticketCreateData(tx, {
          userId: existing.userId,
          eventId: item.eventId,
          ticketTypeId: item.ticketTypeId,
          orderId: existing.id,
          holderName: existing.customerName,
          holderEmail: existing.customerEmail
        }));
      }
    }

    if (createdTickets.length) {
      await tx.ticket.createMany({ data: createdTickets });
    }

    if (existing.discountCodeId) {
      await tx.discountCode.update({
        where: { id: existing.discountCodeId },
        data: { usedCount: { increment: 1 } }
      });
    }

    const firstInstallment = await tx.paymentInstallment.findFirst({
      where: { orderId: existing.id, sequence: 1 }
    });

    if (firstInstallment) {
      await tx.paymentInstallment.update({
        where: { id: firstInstallment.id },
        data: { status: "PAID", paidAt: new Date(), paymentReferenceId: paymentReference }
      });
    }

    if (existing.userId) {
      const points = Math.floor(existing.totalCents / 1000);
      await tx.user.update({
        where: { id: existing.userId },
        data: {
          loyaltyPoints: { increment: points },
          tags: existing.totalCents >= 500000 ? { push: "VIP" } : undefined
        }
      });
      await tx.loyaltyTransaction.create({
        data: {
          userId: existing.userId,
          orderId: existing.id,
          points,
          reason: "Purchase reward"
        }
      });
    }

    const order = await tx.order.update({
      where: { id: existing.id },
      data: {
        status: existing.balanceDueCents > 0 ? "PARTIALLY_PAID" : "PAID",
        amountPaidCents: existing.paymentMode === "DEPOSIT" ? existing.totalCents - existing.balanceDueCents : existing.totalCents,
        paidAt: new Date(),
        yocoPaymentId: paymentReference
      },
      include: { items: true, tickets: true }
    });

    return { order, shouldSendConfirmation: true };
  });

  if (result.shouldSendConfirmation) await sendOrderConfirmation(result.order);
  return result.order;
}

export async function syncPaidOrderFromYoco(orderId: string, paymentReference?: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: { id: true, status: true, yocoCheckoutId: true }
  });

  if (!order?.yocoCheckoutId || order.status !== "PENDING") return;

  await syncPaidOrderFromYocoCheckout(order.yocoCheckoutId, paymentReference);
}

export async function syncPaidOrderFromYocoCheckout(checkoutId: string, paymentReference?: string) {
  const order = await prisma.order.findUnique({
    where: { yocoCheckoutId: checkoutId },
    select: { id: true, status: true }
  });

  if (!order || order.status !== "PENDING") return;

  const checkout = await getYocoCheckout(checkoutId);
  if (!isYocoPaidStatus(checkout.status)) return;

  await markOrderPaid(order.id, paymentReference ?? checkout.id);
}

export async function releaseReservedInventory(orderId: string) {
  await prisma.$transaction(async (tx) => {
    const order = await tx.order.findUnique({
      where: { id: orderId },
      include: { items: true }
    });

    if (!order || order.status !== "PENDING") return;
    const claimed = await tx.order.updateMany({ where: { id: order.id, status: 'PENDING' }, data: { status: 'FAILED' } });
    if (claimed.count !== 1) return;

    for (const item of order.items as OrderItem[]) {
      if (item.type === "PRODUCT" && item.productId) {
        await tx.product.update({
          where: { id: item.productId },
          data: { stock: { increment: item.quantity } }
        });
      }

      if (item.type === "TICKET" && item.ticketTypeId) {
        await tx.ticketType.update({
          where: { id: item.ticketTypeId },
          data: { sold: { decrement: item.quantity } }
        });
      }
    }

    await tx.order.update({
      where: { id: order.id },
      data: { status: "FAILED" }
    });
  });
}

export async function adminMetrics() {
  const [orders, ticketsSold, productItems, users] = await Promise.all([
    prisma.order.findMany({ where: { status: "PAID" }, select: { totalCents: true, createdAt: true } }),
    prisma.ticket.count({ where: { order: { status: "PAID" } } }),
    prisma.orderItem.aggregate({
      where: { type: "PRODUCT", order: { status: "PAID" } },
      _sum: { quantity: true }
    }),
    prisma.user.count()
  ]);

  const revenue = orders.reduce((sum, order) => sum + order.totalCents, 0);
  const salesByDay = orders.reduce<Record<string, number>>((acc, order) => {
    const key = order.createdAt.toISOString().slice(0, 10);
    acc[key] = (acc[key] ?? 0) + order.totalCents / 100;
    return acc;
  }, {});

  return {
    revenue,
    ticketsSold,
    productsSold: productItems._sum.quantity ?? 0,
    users,
    sales: Object.entries(salesByDay).map(([date, total]) => ({ date, total }))
  };
}
