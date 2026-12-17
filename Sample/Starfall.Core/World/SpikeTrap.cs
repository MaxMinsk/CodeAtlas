using Starfall.Core.Characters;
using Starfall.Core.Combat;

namespace Starfall.Core.World;

public sealed class SpikeTrap(DamageService damage)
{
    public void OnEnter(Character character)
    {
        damage.ApplyDamage(character, 15);
    }
}
