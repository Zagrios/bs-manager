import { compareCodeUnits } from "shared/helpers/string.helpers";

describe("compareCodeUnits", () => {
    it("sorts like sort() without a compare function", () => {
        // Upper case before lower case, unlike localeCompare
        expect(["b", "Z", "a", "é", "B", "", "a"].sort(compareCodeUnits)).toEqual(["", "B", "Z", "a", "a", "b", "é"]);
    });
});
