using Starfall.Core.Characters;

namespace Starfall.Core.Abilities;

public sealed class HealingAura
{
    public void Cast(Player player)
    {
        player.Heal(25);
    }
}
