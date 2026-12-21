select * from {{ ref('reconciliation') }} where reconciled is not true
