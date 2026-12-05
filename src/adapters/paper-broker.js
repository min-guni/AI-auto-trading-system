// recover must reconcile the same client order after an ambiguous submission.
// A future adapter may poll or consume broker events in report. Return cumulative
// executed shares and gross KRW (decimal integer strings), including on cancellation.
export const paperBroker = {
  name: 'paper-v1',
  async submit(order) { return { orderId: 'paper-' + order.id }; },
  async recover(order) { return this.submit(order); },
  async report(order) {
    return { orderId: order.remote_id, status: 'FILLED', shares: order.shares,
      won: String(BigInt(order.shares) * BigInt(order.price)) };
  }
};
