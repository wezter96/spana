import Std

/-!
Model of Spana's exclusive work-unit scheduler (`packages/spana/src/core/scheduling.ts`).

A work unit holds a set of lock keys. A unit may start only when none of its locks is
held by a running unit. The model proves the properties the scheduler relies on:
claiming keeps running units mutually exclusive, a claim strictly shrinks the
available queue (so a run terminates), and the claimed unit moves to running.
-/

namespace Spana.Scheduler

structure Unit where
  id : Nat
  locks : List Nat
  deriving Repr, DecidableEq

structure State where
  available : List Unit
  running : List Unit
  done : List Unit
  deriving Repr

/-- Two lock sets share no key. -/
def LocksDisjoint (a b : List Nat) : Prop :=
  ∀ x ∈ a, x ∉ b

/-- Running units hold pairwise-disjoint lock sets. -/
def MutuallyExclusive (units : List Unit) : Prop :=
  units.Pairwise fun a b => LocksDisjoint a.locks b.locks

/-- `u` can start without waiting for any running unit. -/
def Free (u : Unit) (running : List Unit) : Prop :=
  ∀ r ∈ running, LocksDisjoint u.locks r.locks

/-- Move `u` from the available queue to the running set. -/
def claim (s : State) (u : Unit) (_hmem : u ∈ s.available) (_hfree : Free u s.running) : State :=
  { available := s.available.erase u
    running := u :: s.running
    done := s.done }

/-- One claim step. -/
inductive Claim : State → State → Prop where
  | step (s : State) (u : Unit) (hmem : u ∈ s.available) (hfree : Free u s.running) :
      Claim s (claim s u hmem hfree)

/-- Claiming keeps the running units mutually exclusive. -/
theorem claim_mutuallyExclusive (s : State) (u : Unit) (hmem : u ∈ s.available)
    (hfree : Free u s.running) (hrunning : MutuallyExclusive s.running) :
    MutuallyExclusive (claim s u hmem hfree).running := by
  simp only [claim, MutuallyExclusive, List.pairwise_cons]
  exact ⟨hfree, hrunning⟩

/-- A claim strictly shortens the available queue. -/
theorem claim_available_lt (s : State) (u : Unit) (hmem : u ∈ s.available)
    (hfree : Free u s.running) :
    (claim s u hmem hfree).available.length < s.available.length := by
  simp only [claim]
  have hpos := List.length_pos_of_mem hmem
  have := List.length_erase_of_mem hmem
  omega

/-- A claim strictly grows the running set. -/
theorem claim_running_lt (s : State) (u : Unit) (hmem : u ∈ s.available)
    (hfree : Free u s.running) :
    s.running.length < (claim s u hmem hfree).running.length := by
  simp [claim]

/-- The claimed unit is running afterwards. -/
theorem claim_mem_running (s : State) (u : Unit) (hmem : u ∈ s.available)
    (hfree : Free u s.running) :
    u ∈ (claim s u hmem hfree).running := by
  simp [claim]

/-- The claimed unit is no longer available afterwards. -/
theorem claim_not_mem_available (s : State) (u : Unit) (hmem : u ∈ s.available)
    (hfree : Free u s.running) (hnd : s.available.Nodup) :
    u ∉ (claim s u hmem hfree).available := by
  simp only [claim]
  exact hnd.not_mem_erase

/-- Claiming never loses an available unit other than the claimed one. -/
theorem claim_mem_available_of_ne (s : State) (u v : Unit) (hmem : u ∈ s.available)
    (hfree : Free u s.running) (hv : v ∈ s.available) (hne : v ≠ u) :
    v ∈ (claim s u hmem hfree).available := by
  simp only [claim]
  rw [List.mem_erase_of_ne hne]
  exact hv

/-- Every claim step shortens the available queue. -/
theorem Claim.available_lt {s t : State} (h : Claim s t) :
    t.available.length < s.available.length := by
  cases h
  exact claim_available_lt _ _ _ _

/-- An infinite run of claims is impossible: the available queue is a decreasing `Nat`. -/
theorem no_infinite_claims (f : Nat → State) (h : ∀ n, Claim (f n) (f (n + 1))) : False := by
  have hdec : ∀ n, (f (n + 1)).available.length < (f n).available.length := fun n =>
    Claim.available_lt (h n)
  have hbound : ∀ n, (f n).available.length + n ≤ (f 0).available.length := by
    intro n
    induction n with
    | zero => simp
    | succ k ih =>
      have := hdec k
      omega
  have := hbound ((f 0).available.length + 1)
  omega

end Spana.Scheduler
