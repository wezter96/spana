import Std

/-!
Executable model of Spana's XML attribute scanner (`parseAttributes` in
`packages/spana/src/drivers/common/xml-tokenizer.ts`), used as a differential oracle:
the Bun test feeds the same attribute text to this model (through `attrs-oracle`) and to
the TypeScript implementation and compares the key/value pairs.
-/

namespace Spana.Attrs

/-- JS regex `[\w-]`: letters, digits, underscore, hyphen. -/
def isWord (c : Char) : Bool :=
  c.isAlphanum || c == '_' || c == '-'

def takeWhile (p : Char → Bool) : List Char → List Char × List Char
  | [] => ([], [])
  | c :: cs =>
    if p c then
      let (taken, rest) := takeWhile p cs
      (c :: taken, rest)
    else ([], c :: cs)

def takeUntilQuote : List Char → List Char × List Char
  | [] => ([], [])
  | '"' :: cs => ([], cs)
  | c :: cs =>
    let (taken, rest) := takeUntilQuote cs
    (c :: taken, rest)

theorem takeWhile_snd_length_le (p : Char → Bool) :
    ∀ cs : List Char, (takeWhile p cs).2.length ≤ cs.length
  | [] => by simp [takeWhile]
  | c :: cs => by
    by_cases h : p c
    · have ih := takeWhile_snd_length_le p cs
      simp [takeWhile, h]
      omega
    · simp [takeWhile, h]

theorem takeWhile_snd_length_lt (p : Char → Bool) {c : Char} {cs : List Char} (h : p c) :
    (takeWhile p (c :: cs)).2.length < (c :: cs).length := by
  have ih := takeWhile_snd_length_le p cs
  simp [takeWhile, h]
  omega

theorem takeUntilQuote_snd_length_le :
    ∀ cs : List Char, (takeUntilQuote cs).2.length ≤ cs.length
  | [] => by simp [takeUntilQuote]
  | c :: cs => by
    by_cases h : c = '"'
    · subst h
      simp [takeUntilQuote]
    · have ih := takeUntilQuote_snd_length_le cs
      simp [takeUntilQuote]
      omega

/-- Parse `key="value"` pairs, matching the TypeScript scanner on well-formed input. -/
partial def parseAttrs : List Char → List (String × String)
  | [] => []
  | c :: cs =>
    if isWord c then
      let (key, rest) := takeWhile isWord (c :: cs)
      match rest with
      | '=' :: '"' :: rest' =>
        let (value, rest'') := takeUntilQuote rest'
        (String.ofList key, String.ofList value) :: parseAttrs rest''
      | _ => parseAttrs rest
    else parseAttrs cs

end Spana.Attrs
