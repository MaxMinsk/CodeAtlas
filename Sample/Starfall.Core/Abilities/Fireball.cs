using Starfall.Core.Characters;
using Starfall.Core.Combat;

namespace Starfall.Core.Abilities;

public sealed class Fireball(DamageService damage)
{
    private const int BaseDamage = 35;

    public int Cast(Character target)
    {
        return damage.ApplyDamage(target, BaseDamage);
    }
}
