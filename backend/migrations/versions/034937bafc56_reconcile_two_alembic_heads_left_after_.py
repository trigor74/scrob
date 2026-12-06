"""reconcile two alembic heads left after the sync-v2.42.0 merge

Revision ID: 034937bafc56
Revises: e25c5c24dd9a, listautowatch
Create Date: 2026-12-06 11:54:15.555380

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = '034937bafc56'
down_revision: Union[str, Sequence[str], None] = ('e25c5c24dd9a', 'listautowatch')
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    pass


def downgrade() -> None:
    """Downgrade schema."""
    pass
