// Pure arithmetic over independently aggregated financial records.
export function calculatePettyCashBalances({ receivedAmount = 0, registeredAmount = 0, approvedAmount = 0 } = {}) {
  const received = BigInt(receivedAmount);
  const registered = BigInt(registeredAmount);
  const approved = BigInt(approvedAmount);
  return {
    receivedAmount: received.toString(),
    registeredAmount: registered.toString(),
    approvedAmount: approved.toString(),
    unregisteredBalance: (received - registered).toString(),
    unsettledBalance: (registered - approved).toString(),
    totalOutstandingBalance: (received - approved).toString(),
  };
}
