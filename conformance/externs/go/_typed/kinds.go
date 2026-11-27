// Enum values across the extern boundary (docs/IR.md §5); see ../../ts/kinds.ts. The file becomes
// part of the generated package, whose Kind and Open types it uses (so it is not in the externs
// package's own tests).
package externs

import "fmt"

var kindOrder = []Kind{KindSys, KindVram, KindOther}

func kindIndex(k Kind) int {
	for i, x := range kindOrder {
		if x == k {
			return i
		}
	}
	panic(fmt.Sprintf("expected a Kind member, got %d", k))
}

func shade(k Kind, by uint8) Kind { return kindOrder[(kindIndex(k)+int(by))%len(kindOrder)] }

func openOf(v uint8) Open { return Open(v) }

type kindByte struct{}

func (kindByte) Size([]byte, []any) (int, bool, error) { return 1, true, nil }

// Read returns any byte as a Kind: an unknown value is the runtime's CODEC error.
func (kindByte) Read(b []byte, _ []any) (Kind, error) { return Kind(b[0]), nil }

func (kindByte) Write(v Kind, _ []any) ([]byte, error) {
	return []byte{byte(kindOrder[kindIndex(v)])}, nil
}

var KindByte = kindByte{}
