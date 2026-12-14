# `laundry_pos_hidden` arrived in 1.5.29 meaning "this contact holds an internal
# login". That covered exactly ONE person in this database - the owner - because
# 17 of the shop's 18 employees have no login at all; their contacts (BETH, NITA,
# CARL and the rest) sat in the register's customer search like any customer.
#
# 1.5.30 widens the rule to any employee's work contact. A stored computed field
# is only recomputed by Odoo when its column is NEW, so on a database that
# already ran 1.5.29 the widened rule would never be applied to the contacts
# already stored. Clearing the recompute marker by hand is what makes it run.
import logging

_logger = logging.getLogger(__name__)


def migrate(cr, version):
    if not version:
        return
    cr.execute("""
        SELECT id FROM ir_model_fields
         WHERE model = 'res.partner' AND name = 'laundry_pos_hidden'
    """)
    if not cr.fetchone():
        # 1.5.29 was never installed here; the ORM creates the column later in
        # this same upgrade and computes it over the whole book itself.
        return
    cr.execute("""
        UPDATE res_partner p
           SET laundry_pos_hidden = TRUE
          FROM hr_employee e
         WHERE e.work_contact_id = p.id
           AND COALESCE(p.laundry_pos_hidden, FALSE) IS DISTINCT FROM TRUE
    """)
    _logger.info(
        "laundry_pos: hid %s staff contact(s) from the register's customer search",
        cr.rowcount,
    )
