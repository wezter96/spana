import Spana.Attrs

/-!
Deterministic attribute corpus for the differential test
(`packages/spana/src/drivers/common/attrs-oracle.test.ts`).

Each output line is `input␟key␞value␟key␞value...` (unit/record separators), so values may
contain any ordinary character. The corpus avoids `"` inside values and `&` entirely, so the
semicolon-free comparison isolates the scanner rather than entity decoding.
-/

open Spana.Attrs

def unitSep : String := "\u241F"
def recordSep : String := "\u241E"

/-- Small deterministic LCG so the corpus is reproducible in Lean and needs no dependency. -/
def lcg (seed : Nat) : Nat :=
  (seed * 1103515245 + 12345) % 2147483648

def keyChars : List Char :=
  ("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-").toList

def valueChars : List Char :=
  ("abcdefghijklmnopqrstuvwxyz ABC0123456789_-<>'").toList

def genString (chars : List Char) (length seed : Nat) : Nat × String :=
  let rec go (n seed acc : Nat) (out : List Char) : Nat × List Char :=
    match n with
    | 0 => (seed, out.reverse)
    | n + 1 =>
      let seed := lcg seed
      match chars with
      | [] => (seed, out.reverse)
      | _ =>
        let char := chars.getD (seed % chars.length) 'a'
        go n seed (acc + 1) (char :: out)
  let (seed, chars) := go length seed 0 []
  (seed, String.ofList chars)

def genCase (seed : Nat) : Nat × String :=
  let (seed, key) := genString keyChars (1 + seed % 5) seed
  let (seed, value) := genString valueChars (seed % 9) seed
  (seed, s!"{key}=\"{value}\"")

/-- The fixed edge cases first, then generated pairs and two-attribute lines. -/
def corpus : List String :=
  let generated :=
    ((List.range 120).foldl
      (fun (state : Nat × List String) _ =>
        let (seed, one) := genCase state.1
        let (seed, two) := genCase seed
        (seed, [one ++ " " ++ two, one] ++ state.2))
      (42, [])).2
  [
    "",
    "id=\"\"",
    "id=\"a\"",
    "class-name=\"btn primary\"",
    "text=\"hello world\"",
    "resource-id=\"com.example:id/button\"",
    "data_x=\"under_score\"",
    "bounds=\"[0,0][1080,2400]\"",
    "text=\"quote ' inside\"",
    "text=\"angle < and > brackets\""
  ] ++ generated

def render (input : String) : String :=
  let attrs := parseAttrs input.toList
  let fields := attrs.map fun (key, value) => key ++ recordSep ++ value
  String.intercalate unitSep (input :: fields)

def main : IO Unit := do
  for input in corpus do
    IO.println (render input)
