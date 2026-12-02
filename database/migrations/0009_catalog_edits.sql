GRANT UPDATE (name) ON auto_finance.holders TO auto_finance_api;
GRANT UPDATE (name, holder_id, opening_balance_cents, opening_date, include_in_balance)
  ON auto_finance.accounts TO auto_finance_api;
GRANT UPDATE (name, holder_id, payment_account_id, last_four, limit_cents, closing_day, due_day)
  ON auto_finance.cards TO auto_finance_api;
