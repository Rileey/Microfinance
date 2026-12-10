/** M-4.7 — electricity. The flow lives in `VerifiedBillFlow`; this is its copy. */
import { VerifiedBillFlow } from "../../payments/VerifiedBillFlow";

export default function Electricity() {
  return (
    <VerifiedBillFlow
      copy={{
        service: "electricity",
        heading: "Electricity",
        billerLabel: "Electricity company",
        referenceLabel: "Meter number",
        variantLabel: "Meter type",
        variants: [
          { code: "prepaid", name: "Prepaid" },
          { code: "postpaid", name: "Postpaid" },
        ],
        amountFromCatalogue: false,
      }}
    />
  );
}
