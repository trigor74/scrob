"""watchlist auto-remove: fork toggle -> upstream per-list auto-remove (#338)

Апстрім v2.42.0 (#338, listautowatch) додав власне автоприбирання
переглянутого для будь-якого власного списку. Форковий перемикач
user_settings.watchlist_auto_remove (лише нативний watchlist) прибирається:
хто мав його увімкненим — отримує lists.auto_remove_watched = true на своєму
нативному watchlist. auto_remove_since лишається NULL — планувальник апстріму
(core/list_cleanup.py) сам поставить поточний час при першому проході, тож
давніші перегляди не враховуються, як і в нашій логіці.

Revision ID: wlar0003
Revises: 034937bafc56
Create Date: 2026-12-06
"""

from alembic import op
import sqlalchemy as sa


revision = "wlar0003"
down_revision = "034937bafc56"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        "UPDATE lists l SET auto_remove_watched = true "
        "FROM user_settings us WHERE us.user_id = l.user_id AND l.is_watchlist "
        "AND us.watchlist_auto_remove AND NOT l.auto_remove_watched"
    )
    op.drop_column("user_settings", "watchlist_auto_remove")


def downgrade() -> None:
    op.add_column(
        "user_settings",
        sa.Column("watchlist_auto_remove", sa.Boolean(), nullable=False, server_default="false"),
    )
    # Увімкнене автоприбирання нативного watchlist → увімкнений перемикач
    op.execute(
        "UPDATE user_settings us SET watchlist_auto_remove = true "
        "FROM lists l WHERE l.user_id = us.user_id AND l.is_watchlist "
        "AND l.auto_remove_watched"
    )
