-- A loan typed "lent to abebe 500" (or "to Abebe" in the form) stored the
-- person as "To Abebe" and the ledger line as "Lent to To Abebe". A leading
-- to/from/for is the sentence's word, not the name's: new entries drop it
-- (cleanPerson in loans.ts), this repairs the ones already stored. The name
-- is the rest after the first word, its first letter upper case, as named()
-- writes it. updated_at stays, so undoing the capture still works.
UPDATE money_txns
SET description = replace(
  description,
  (SELECT l.person FROM money_loans l WHERE 'loan:' || l.id = money_txns.transfer_id),
  (SELECT upper(substr(ltrim(substr(l.person, instr(l.person, ' ') + 1)), 1, 1))
          || substr(ltrim(substr(l.person, instr(l.person, ' ') + 1)), 2)
   FROM money_loans l WHERE 'loan:' || l.id = money_txns.transfer_id))
WHERE transfer_id IN (
  SELECT 'loan:' || id FROM money_loans
  WHERE (person LIKE 'to %' OR person LIKE 'from %' OR person LIKE 'for %')
    AND trim(substr(person, instr(person, ' ') + 1)) <> '');

UPDATE money_loans
SET person = upper(substr(ltrim(substr(person, instr(person, ' ') + 1)), 1, 1))
             || substr(ltrim(substr(person, instr(person, ' ') + 1)), 2)
WHERE (person LIKE 'to %' OR person LIKE 'from %' OR person LIKE 'for %')
  AND trim(substr(person, instr(person, ' ') + 1)) <> '';
