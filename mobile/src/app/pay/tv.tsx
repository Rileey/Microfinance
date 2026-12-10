/** M-4.8 — cable TV. Same flow as electricity, different words and a bouquet. */
import { VerifiedBillFlow } from "../../payments/VerifiedBillFlow";

export default function Tv() {
  return (
    <VerifiedBillFlow
      copy={{
        service: "tv",
        heading: "Cable TV",
        billerLabel: "Provider",
        referenceLabel: "Smartcard number",
        amountFromCatalogue: true,
      }}
    />
  );
}
