/** Cases for conformance/cases/streams-hidden: carriers of streams marked @hidden. */
import { area, parse, ser, w, xorBytes, type Case } from "../lib.ts";
import { abc, abcContent, content, fit, inner } from "./streams.ts";

/** RebuiltLengths: total 6, first 4, then two elements of 4 and 2 bytes. */
const rebuilt = "060404030102030201" + "02";

const cases: Case[] = [
  parse(
    "from a hidden field",
    "FromFieldHidden",
    w()
      .u8(4)
      .raw(xorBytes(inner(1, 2), 0x20)),
    {
      n: 4,
      inner: { a: 1, b: 2 }
    }
  ),
  ser(
    "from a hidden field on write",
    "FromFieldHidden",
    { inner: { a: 0, b: 0xffff } },
    w()
      .u8(4)
      .raw(xorBytes(inner(0, 0xffff), 0x20))
  ),
  parse("hidden fragments", "MiniFragHidden", fit, { version: 1, content }),
  ser("hidden fragments split where each piece fits", "MiniFragHidden", { content }, fit),
  parse("three hidden fragments", "MiniFragHidden", abc, { version: 1, content: abcContent }),
  ser("three hidden fragments on write", "MiniFragHidden", { content: abcContent }, abc),
  ser("no content, no hidden fragments", "MiniFragHidden", { content: "" }, "01"),
  parse("no hidden fragments", "MiniFragHidden", "01", { version: 1, content: "" }),
  // formulas of another struct see the rebuilt carriers, not the input's (A17)
  parse("lengths of hidden carriers", "RebuiltLengths", rebuilt, {
    total: 6,
    first: 4,
    ps: [
      { n: 4, x: { k: 3, v: "010203" } },
      { n: 2, x: { k: 1, v: "02" } }
    ]
  }),
  ser(
    "lengths of hidden carriers on write",
    "RebuiltLengths",
    { ps: [{ x: { v: "010203" } }, { x: { v: "02" } }] },
    rebuilt
  ),
  ser(
    "lengths of rebuilt carriers, not the input's",
    "RebuiltShown",
    {
      ps: [
        { n: 1, d: "00", x: { v: "010203" } },
        { n: 1, d: "00", x: { v: "02" } }
      ]
    },
    w().u8(6).raw(rebuilt.slice(4))
  )
];

export default area(
  "streams-hidden",
  "@hidden carriers of streams: out of the JSON, derived on write from the `from` field.",
  cases
);
