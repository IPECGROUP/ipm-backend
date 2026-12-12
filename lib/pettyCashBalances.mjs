export function combinePettyCashBalances(legacy, expenses = {}) {
  const value = (input) => BigInt(input || "0");
  const remaining = (balance, deduction) => {
    const result = value(balance) - value(deduction);
    return (result > 0n ? result : 0n).toString();
  };
  return {
    receivedAmount: String(legacy.receivedAmount || "0"),
    registeredAmount: (value(legacy.registeredAmount) + value(expenses.registeredAmount)).toString(),
    approvedAmount: (value(legacy.approvedAmount) + value(expenses.approvedAmount)).toString(),
    unregisteredBalance: remaining(legacy.unregisteredBalance, expenses.registeredAmount),
    unsettledBalance: remaining(legacy.unsettledBalance, expenses.approvedAmount),
  };
}
